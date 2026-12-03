// Slate for macOS. Each board is a window with a WKWebView showing web/index.html; the home
// window shows web/home.html. This file handles what a web page can't: windows, menus, files,
// the clipboard, and (with Google.swift) Google Drive.
// Build: ./build.sh   (needs Xcode or the Command Line Tools: xcode-select --install)

import Cocoa
import CryptoKit
import UniformTypeIdentifiers
import WebKit

let boardType = UTType("local.slate.board") ?? UTType(filenameExtension: "slate") ?? .data
let slatePasteboardType = NSPasteboard.PasteboardType("local.slate.elements")

/// A JavaScript string literal for any Swift string.
func jsString(_ s: String) -> String {
    let data = try! JSONSerialization.data(withJSONObject: [s])
    return String(String(data: data, encoding: .utf8)!.dropFirst().dropLast())
}

func orNull(_ v: Any?) -> Any { v ?? NSNull() }

func jsonLiteral(_ obj: Any) -> String {
    String(data: (try? JSONSerialization.data(withJSONObject: obj)) ?? Data("null".utf8), encoding: .utf8)!
}

/// WKUserContentController keeps its handlers alive; this breaks the cycle.
final class WeakHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler) { self.target = target }
    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
        target?.userContentController(c, didReceive: m)
    }
}

// MARK: - where boards live

enum Storage: Equatable {
    case none                         // a new board nothing has been drawn on yet
    case local(URL)                   // a .slate file on this Mac
    case drive(id: String, name: String)

    var key: String? {
        switch self {
        case .none: return nil
        case .local(let url): return "local:" + url.standardizedFileURL.path
        case .drive(let id, _): return "drive:" + id
        }
    }
}

enum Library {
    /// iCloud Drive, if this Mac has it turned on. Files there sync through the user's Apple ID.
    static var iCloudFolder: URL? {
        let base = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Mobile Documents/com~apple~CloudDocs", isDirectory: true)
        guard FileManager.default.fileExists(atPath: base.path) else { return nil }
        let d = base.appendingPathComponent("Slate", isDirectory: true)
        try? FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
        return d
    }

    static func isInICloud(_ url: URL) -> Bool { url.path.contains("/Mobile Documents/com~apple~CloudDocs/") }

    /// Where new boards go: "mac", "icloud" or "drive".
    static var newBoardsIn: String {
        get {
            let v = UserDefaults.standard.string(forKey: "newBoardsIn") ?? "mac"
            if v == "drive" && !Google.shared.signedIn { return iCloudFolder != nil ? "icloud" : "mac" }
            if v == "icloud" && iCloudFolder == nil { return "mac" }
            return v
        }
        set { UserDefaults.standard.set(newValue, forKey: "newBoardsIn") }
    }

    /// The folder for new boards that aren't on Google Drive.
    static var newBoardFolder: URL { newBoardsIn == "icloud" ? (iCloudFolder ?? folder) : folder }

    /// Boards on this Mac go here.
    static var folder: URL {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        let d = docs.appendingPathComponent("Slate", isDirectory: true)
        try? FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
        return d
    }

    static var thumbnails: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        let d = base.appendingPathComponent("Slate/Thumbnails", isDirectory: true)
        try? FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
        return d
    }

    static func thumbURL(_ key: String) -> URL {
        let hash = SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
        return thumbnails.appendingPathComponent(hash + ".png")
    }

    static func saveThumb(_ key: String, _ png: Data?) {
        guard let png = png else { try? FileManager.default.removeItem(at: thumbURL(key)); return }
        try? png.write(to: thumbURL(key))
    }

    static func thumbDataURL(_ key: String) -> String? {
        guard let d = try? Data(contentsOf: thumbURL(key)) else { return nil }
        return "data:image/png;base64," + d.base64EncodedString()
    }

    static func uniqueURL(_ name: String, in dir: URL? = nil, except: URL? = nil) -> URL {
        let dir = dir ?? newBoardFolder
        let clean = name.replacingOccurrences(of: "/", with: "-").replacingOccurrences(of: ":", with: "-")
        var url = dir.appendingPathComponent(clean).appendingPathExtension("slate")
        var n = 2
        while FileManager.default.fileExists(atPath: url.path), url.standardizedFileURL != except?.standardizedFileURL {
            url = dir.appendingPathComponent("\(clean) \(n)").appendingPathExtension("slate")
            n += 1
        }
        return url
    }

    /// Boards in the Slate folder plus .slate files opened from anywhere else.
    static func localBoards() -> [URL] {
        var seen = Set<String>(), out: [URL] = []
        var inFolders: [URL] = []
        for dir in [folder, iCloudFolder].compactMap({ $0 }) {
            inFolders += (try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)) ?? []
        }
        for url in inFolders + NSDocumentController.shared.recentDocumentURLs
        where url.pathExtension == "slate" && FileManager.default.fileExists(atPath: url.path) {
            let p = url.standardizedFileURL.path
            if seen.insert(p).inserted { out.append(url) }
        }
        return out
    }
}

// MARK: - one board window

final class Board: NSObject, NSWindowDelegate, WKScriptMessageHandler, WKUIDelegate, WKNavigationDelegate, NSMenuItemValidation {
    let window: NSWindow
    let webView: WKWebView
    private(set) var storage: Storage
    private var pendingData: Data?
    private var ready = false
    private var closing = false
    private var saving = false
    private var queued: (String, Data?)?
    private var lastSaveFailed = false
    private var proposedName: String?
    private(set) var dirty = false { didSet { window.isDocumentEdited = dirty } }
    var onClose: ((Board) -> Void)?
    var onSaved: (() -> Void)?

    init(storage: Storage, data: Data?, cascadeFrom: NSWindow?) {
        self.storage = storage
        pendingData = data
        let config = WKWebViewConfiguration()
        webView = WKWebView(frame: NSRect(x: 0, y: 0, width: 1200, height: 800), configuration: config)
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1200, height: 800),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        super.init()
        config.userContentController.add(WeakHandler(self), name: "slate")
        webView.uiDelegate = self
        webView.navigationDelegate = self
        window.contentView = webView
        window.minSize = NSSize(width: 640, height: 420)
        window.delegate = self
        window.isReleasedWhenClosed = false
        if let other = cascadeFrom {
            window.setFrame(other.frame, display: false)
            window.setFrameTopLeftPoint(window.cascadeTopLeft(from: NSPoint(x: other.frame.minX, y: other.frame.maxY)))
        } else if !window.setFrameUsingName("SlateBoard") {
            window.center()
        }
        if cascadeFrom == nil { window.setFrameAutosaveName("SlateBoard") }
        updateTitle()

        let web = Bundle.main.resourceURL!.appendingPathComponent("web")
        webView.loadFileURL(web.appendingPathComponent("index.html"), allowingReadAccessTo: web)
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(webView)
    }

    var title: String {
        switch storage {
        case .none: return proposedName ?? "Untitled board"
        case .local(let url): return url.deletingPathExtension().lastPathComponent
        case .drive(_, let name): return name.hasSuffix(".slate") ? String(name.dropLast(6)) : name
        }
    }

    private func updateTitle() {
        window.title = title
        if case .local(let url) = storage { window.representedURL = url } else { window.representedURL = nil }
        switch storage {
        case .none: window.subtitle = ""
        case .local(let url): window.subtitle = Library.isInICloud(url) ? "iCloud Drive" : "On this Mac"
        case .drive: window.subtitle = lastSaveFailed ? "Google Drive (not saved yet, offline)" : "Google Drive"
        }
    }

    func js(_ code: String, _ done: ((Any?) -> Void)? = nil) {
        webView.evaluateJavaScript(code) { result, _ in done?(result) }
    }

    // MARK: messages from the page

    func userContentController(_ c: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let type = body["type"] as? String else { return }
        let data = body["data"] as? String
        let thumb = (body["thumb"] as? String).flatMap { Data(base64Encoded: $0) }
        switch type {
        case "ready":
            ready = true
            if let d = pendingData { pendingData = nil; show(d) }
        case "dirty":
            dirty = body["dirty"] as? Bool ?? true
        case "autosave", "save":
            if let data = data { persist(data, thumb) }
        case "saveAs":
            if let data = data { saveAs(data, thumb) }
        case "exportPNG":
            if let b64 = data, let png = Data(base64Encoded: b64) { exportPNG(png) }
        default: break
        }
    }

    private func show(_ data: Data) {
        js("slate.open('\(data.base64EncodedString())', \(jsString(title)))") { ok in
            if (ok as? Bool) == true { self.js("slate.saved()") }
        }
    }

    // MARK: saving

    /// Writes the board where it lives. A new board gets its file here, on the first change.
    func persist(_ text: String, _ thumb: Data?, _ done: ((Bool) -> Void)? = nil) {
        if saving { queued = (text, thumb); done?(true); return }
        let body = Data(text.utf8)
        let finished: (Bool) -> Void = { ok in
            self.saving = false
            self.lastSaveFailed = !ok
            self.updateTitle()
            if ok {
                if let key = self.storage.key { Library.saveThumb(key, thumb) }
                self.js("slate.saved()")
                self.onSaved?()
            }
            if let q = self.queued { self.queued = nil; self.persist(q.0, q.1, done) } else { done?(ok) }
        }
        saving = true
        switch storage {
        case .none:
            if Library.newBoardsIn == "drive" {
                let name = (proposedName ?? Board.defaultName()) + ".slate"
                Google.shared.upload(id: nil, name: name, body: body, thumbnail: thumb) { id in
                    if let id = id {
                        self.storage = .drive(id: id, name: name)
                        finished(true)
                    } else {
                        // Drive can't be reached: keep the board on this Mac instead of losing it.
                        self.storage = .local(Library.uniqueURL(String(name.dropLast(6)), in: Library.folder))
                        self.saving = false
                        self.persist(text, thumb, done)
                        self.js("slate.toast('Google Drive is not reachable, so this board was saved on this Mac.')")
                    }
                }
            } else {
                let url = Library.uniqueURL(proposedName ?? Board.defaultName())
                storage = .local(url)
                finished(write(body, to: url))
            }
        case .local(let url):
            finished(write(body, to: url))
        case .drive(let id, _):
            Google.shared.upload(id: id, name: nil, body: body, thumbnail: thumb) { newID in
                if newID == nil { self.js("slate.toast('Couldn’t reach Google Drive. Slate will try again with your next change.')") }
                finished(newID != nil)
            }
        }
    }

    static func defaultName() -> String {
        let f = DateFormatter()
        f.dateFormat = "d MMM yyyy, HH.mm"
        return "Board " + f.string(from: Date())
    }

    @discardableResult
    func write(_ data: Data, to url: URL) -> Bool {
        do {
            try data.write(to: url, options: .atomic)
            NSDocumentController.shared.noteNewRecentDocumentURL(url)
            return true
        } catch {
            showError("Couldn't save \(url.lastPathComponent)", error.localizedDescription)
            return false
        }
    }

    func saveAs(_ text: String, _ thumb: Data?) {
        let panel = NSSavePanel()
        panel.allowedContentTypes = [boardType]
        panel.nameFieldStringValue = title + ".slate"
        panel.beginSheetModal(for: window) { response in
            guard response == .OK, let url = panel.url, self.write(Data(text.utf8), to: url) else { return }
            self.storage = .local(url)
            Library.saveThumb(self.storage.key!, thumb)
            self.updateTitle()
            self.js("slate.saved()")
            self.onSaved?()
        }
    }

    func exportPNG(_ png: Data) {
        let panel = NSSavePanel()
        panel.allowedContentTypes = [.png]
        panel.nameFieldStringValue = title + ".png"
        panel.beginSheetModal(for: window) { response in
            guard response == .OK, let url = panel.url else { return }
            do { try png.write(to: url) } catch { self.showError("Couldn't export the picture", error.localizedDescription) }
        }
    }

    func showError(_ title: String, _ detail: String) {
        let a = NSAlert()
        a.messageText = title
        a.informativeText = detail
        a.beginSheetModal(for: window)
    }

    // MARK: rename, move to Drive

    @objc func renameBoard(_ sender: Any?) {
        let a = NSAlert()
        a.messageText = "Rename board"
        a.addButton(withTitle: "Rename")
        a.addButton(withTitle: "Cancel")
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 260, height: 24))
        field.stringValue = title
        a.accessoryView = field
        a.window.initialFirstResponder = field
        a.beginSheetModal(for: window) { response in
            let name = field.stringValue.trimmingCharacters(in: .whitespaces)
            guard response == .alertFirstButtonReturn, !name.isEmpty, name != self.title else { return }
            let oldKey = self.storage.key
            switch self.storage {
            case .none:
                self.proposedName = name
                self.updateTitle()
            case .local(let url):
                let dest = Library.uniqueURL(name, in: url.deletingLastPathComponent(), except: url)
                do {
                    try FileManager.default.moveItem(at: url, to: dest)
                    self.storage = .local(dest)
                    if let old = oldKey, let thumb = try? Data(contentsOf: Library.thumbURL(old)) { Library.saveThumb(self.storage.key!, thumb) }
                    self.updateTitle()
                    self.onSaved?()
                } catch {
                    self.showError("Couldn't rename the board", error.localizedDescription)
                }
            case .drive(let id, _):
                Google.shared.rename(id, to: name + ".slate") { ok in
                    if ok { self.storage = .drive(id: id, name: name + ".slate"); self.updateTitle(); self.onSaved?() }
                    else { self.showError("Couldn't rename the board", "Google Drive is not reachable right now.") }
                }
            }
        }
    }

    @objc func moveToDrive(_ sender: Any?) {
        guard Google.shared.signedIn else {
            showError("Sign in to Google first", "Open the home screen (Window → Home) and click Sign in with Google.")
            return
        }
        guard case .local(let url) = storage else { return }
        js("slate.serialize()") { result in
            guard let text = result as? String else { return }
            self.js("slate.thumbnail()") { t in
                let thumb = (t as? String).flatMap { Data(base64Encoded: $0) }
                let name = self.title + ".slate"
                Google.shared.upload(id: nil, name: name, body: Data(text.utf8), thumbnail: thumb) { id in
                    guard let id = id else { self.showError("Couldn't move the board", "Google Drive is not reachable right now."); return }
                    let oldKey = self.storage.key
                    self.storage = .drive(id: id, name: name)
                    Library.saveThumb(self.storage.key!, thumb)
                    if let old = oldKey { Library.saveThumb(old, nil) }
                    NSWorkspace.shared.recycle([url]) { _, _ in }
                    self.updateTitle()
                    self.js("slate.toast('Moved to Google Drive')")
                    self.onSaved?()
                }
            }
        }
    }

    // MARK: closing

    /// Saves what hasn't been saved, then closes. done(false) means the user chose to keep it open.
    func tryClose(_ done: @escaping (Bool) -> Void) {
        guard dirty else { closeNow(); done(true); return }
        js("slate.serialize()") { result in
            self.js("slate.thumbnail()") { t in
                guard let text = result as? String else { self.closeNow(); done(true); return }
                let empty = (try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any])
                    .flatMap { $0["elements"] as? [Any] }?.isEmpty ?? false
                if empty && self.storage == .none { self.closeNow(); done(true); return }
                self.persist(text, (t as? String).flatMap { Data(base64Encoded: $0) }) { ok in
                    if ok { self.closeNow(); done(true); return }
                    // Drive is offline: keep a copy on this Mac so nothing is lost.
                    let copy = Library.uniqueURL(self.title + " (offline copy)", in: Library.folder)
                    if self.write(Data(text.utf8), to: copy) {
                        let a = NSAlert()
                        a.messageText = "Google Drive couldn't be reached"
                        a.informativeText = "Your latest changes were saved on this Mac as “\(copy.deletingPathExtension().lastPathComponent)” in Documents › Slate."
                        a.runModal()
                        self.closeNow(); done(true)
                    } else {
                        done(false)
                    }
                }
            }
        }
    }

    private func closeNow() {
        closing = true
        window.close()
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if closing { return true }
        tryClose { _ in }
        return false
    }

    func windowWillClose(_ notification: Notification) {
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "slate")
        onClose?(self)
    }

    // MARK: picture button (input type=file)

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.image]
        panel.beginSheetModal(for: window) { response in completionHandler(response == .OK ? panel.urls : nil) }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if let url = action.request.url, url.scheme == "http" || url.scheme == "https" {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        // The page crashed: reload it with the last saved state.
        ready = false
        switch storage {
        case .local(let url): pendingData = try? Data(contentsOf: url)
        case .drive(let id, _): Google.shared.download(id) { self.pendingData = $0; webView.reload() }; return
        case .none: break
        }
        webView.reload()
    }

    // MARK: menu actions (they reach the key window's delegate through the responder chain)

    @objc func saveBoard(_ sender: Any?) { js("slate.command('save')") }
    @objc func saveBoardAs(_ sender: Any?) { js("slate.command('saveAs')") }
    @objc func exportPicture(_ sender: Any?) { js("slate.command('exportPNG')") }
    @objc func boardUndo(_ sender: Any?) { js("slate.command('undo')") }
    @objc func boardRedo(_ sender: Any?) { js("slate.command('redo')") }
    @objc func boardDuplicate(_ sender: Any?) { js("slate.command('duplicate')") }
    @objc func boardDelete(_ sender: Any?) { js("slate.command('delete')") }
    @objc func boardSelectAll(_ sender: Any?) { js("slate.command('selectAll')") }
    @objc func boardZoomIn(_ sender: Any?) { js("slate.command('zoomIn')") }
    @objc func boardZoomOut(_ sender: Any?) { js("slate.command('zoomOut')") }
    @objc func boardActualSize(_ sender: Any?) { js("slate.command('zoomReset')") }
    @objc func boardFit(_ sender: Any?) { js("slate.command('zoomFit')") }
    @objc func boardBackground(_ sender: Any?) { js("slate.command('background')") }
    @objc func boardHelp(_ sender: Any?) { js("slate.command('help')") }
    @objc func boardTool(_ sender: NSMenuItem) {
        if let t = sender.representedObject as? String { js("slate.command('tool:\(t)')") }
    }

    @objc func validateMenuItem(_ item: NSMenuItem) -> Bool {
        if item.action == #selector(moveToDrive(_:)) {
            if case .local = storage { return Google.shared.signedIn }
            return false
        }
        return true
    }

    // While a text box is open, cut/copy/paste act on its text. Otherwise on the board,
    // through the macOS clipboard, so pictures from other apps paste in and boards share copies.
    private func textAction(_ selector: Selector, sender: Any?, else board: @escaping () -> Void) {
        js("slate.isEditing()") { editing in
            if (editing as? Bool) == true { NSApp.sendAction(selector, to: self.webView, from: sender) } else { board() }
        }
    }

    private func putOnClipboard(_ json: Any?) {
        guard let json = json as? String, !json.isEmpty else { return }
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setString(json, forType: slatePasteboardType)
        pb.setString(json, forType: .string)
    }

    @objc func boardCopy(_ sender: Any?) {
        textAction(#selector(NSText.copy(_:)), sender: sender) { self.js("slate.copyData()") { self.putOnClipboard($0) } }
    }

    @objc func boardCut(_ sender: Any?) {
        textAction(#selector(NSText.cut(_:)), sender: sender) { self.js("slate.cutData()") { self.putOnClipboard($0) } }
    }

    @objc func boardPaste(_ sender: Any?) {
        textAction(#selector(NSText.paste(_:)), sender: sender) { self.pasteFromClipboard() }
    }

    private func pasteFromClipboard() {
        let pb = NSPasteboard.general
        if let json = pb.string(forType: slatePasteboardType) {
            js("slate.pasteText(\(jsString(json)))")
            return
        }
        if let urls = pb.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL],
           let url = urls.first, let type = UTType(filenameExtension: url.pathExtension), type.conforms(to: .image),
           let data = try? Data(contentsOf: url) {
            js("slate.pasteImage('\(data.base64EncodedString())', '\(type.preferredMIMEType ?? "image/png")')")
            return
        }
        if let png = pb.data(forType: .png) {
            js("slate.pasteImage('\(png.base64EncodedString())', 'image/png')")
            return
        }
        if let tiff = pb.data(forType: .tiff), let rep = NSBitmapImageRep(data: tiff),
           let png = rep.representation(using: .png, properties: [:]) {
            js("slate.pasteImage('\(png.base64EncodedString())', 'image/png')")
            return
        }
        if let text = pb.string(forType: .string) {
            js("slate.pasteText(\(jsString(text)))")
        }
    }
}

// MARK: - home window

final class Home: NSObject, NSWindowDelegate, WKScriptMessageHandler {
    let window: NSWindow
    let webView: WKWebView
    weak var app: AppDelegate?
    private var ready = false
    private var driveFiles: [Google.DriveFile] = []
    private var loadingDrive = false
    private var signingIn = false
    private var error: String?
    private var fetchingThumbs = Set<String>()

    func driveName(_ id: String) -> String? { driveFiles.first { $0.id == id }?.name }

    init(app: AppDelegate) {
        self.app = app
        let config = WKWebViewConfiguration()
        webView = WKWebView(frame: NSRect(x: 0, y: 0, width: 980, height: 680), configuration: config)
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 980, height: 680),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        super.init()
        config.userContentController.add(WeakHandler(self), name: "home")
        // a plain title bar in the page's background color, so the window can still be dragged by it
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.backgroundColor = NSColor(srgbRed: 0.965, green: 0.969, blue: 0.976, alpha: 1)
        window.title = "Slate"
        window.contentView = webView
        window.minSize = NSSize(width: 560, height: 420)
        window.delegate = self
        window.isReleasedWhenClosed = false
        if !window.setFrameUsingName("SlateHome") { window.center() }
        window.setFrameAutosaveName("SlateHome")
        let web = Bundle.main.resourceURL!.appendingPathComponent("web")
        webView.loadFileURL(web.appendingPathComponent("home.html"), allowingReadAccessTo: web)
    }

    func show() {
        window.makeKeyAndOrderFront(nil)
        refresh(fromDrive: true)
    }

    func userContentController(_ c: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let type = body["type"] as? String else { return }
        let key = body["key"] as? String
        switch type {
        case "ready": ready = true; refresh(fromDrive: true)
        case "new": app?.newBoard(nil)
        case "open": if let k = key { app?.openKey(k) { self.webView.evaluateJavaScript("home.done(\(jsString(k)))") } }
        case "delete": if let k = key { delete(k) }
        case "signin": signIn()
        case "signout":
            Google.shared.signOut()
            if UserDefaults.standard.string(forKey: "newBoardsIn") == "drive" { Library.newBoardsIn = "mac" }
            driveFiles = []
            render()
        case "newBoardsIn":
            Library.newBoardsIn = body["value"] as? String ?? "mac"
            render()
        default: break
        }
    }

    private func signIn() {
        signingIn = true
        error = nil
        render()
        Google.shared.signIn { err in
            self.signingIn = false
            self.error = err?.localizedDescription
            self.render()
            if err == nil { Library.newBoardsIn = "drive"; self.refresh(fromDrive: true) }
        }
    }

    func refresh(fromDrive: Bool) {
        render()
        guard fromDrive, Google.shared.signedIn, !loadingDrive else { return }
        loadingDrive = true
        render()
        Google.shared.list { files in
            self.loadingDrive = false
            if let files = files { self.driveFiles = files; self.error = nil }
            else { self.error = "Couldn't load your boards from Google Drive. Check the internet connection." }
            self.render()
        }
    }

    func render() {
        guard ready else { return }
        var boards: [[String: Any]] = []
        for url in Library.localBoards() {
            let key = Storage.local(url).key!
            let mod = (try? url.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate
            boards.append(["key": key, "title": url.deletingPathExtension().lastPathComponent,
                           "where": Library.isInICloud(url) ? "icloud" : "local",
                           "modified": (mod?.timeIntervalSince1970 ?? 0) * 1000, "thumb": orNull(Library.thumbDataURL(key))])
        }
        for f in driveFiles {
            let key = "drive:" + f.id
            let thumb = Library.thumbDataURL(key)
            if thumb == nil, let link = f.thumbnailLink, !fetchingThumbs.contains(key) {
                fetchingThumbs.insert(key)
                Google.shared.fetch(link) { data in
                    if let data = data { Library.saveThumb(key, data); self.render() }
                }
            }
            let name = f.name.hasSuffix(".slate") ? String(f.name.dropLast(6)) : f.name
            boards.append(["key": key, "title": name, "where": "drive",
                           "modified": (f.modified?.timeIntervalSince1970 ?? 0) * 1000, "thumb": orNull(thumb)])
        }
        boards.sort { ($0["modified"] as? Double ?? 0) > ($1["modified"] as? Double ?? 0) }
        let state: [String: Any] = [
            "boards": boards,
            "loadingDrive": loadingDrive,
            "error": orNull(error),
            "account": ["configured": Google.shared.configured, "email": orNull(Google.shared.email),
                        "busy": signingIn],
            "newBoardsIn": Library.newBoardsIn,
            "iCloud": Library.iCloudFolder != nil,
        ]
        webView.evaluateJavaScript("home.render(\(jsonLiteral(state)))")
    }

    private func delete(_ key: String) {
        let title: String
        if key.hasPrefix("local:") { title = URL(fileURLWithPath: String(key.dropFirst(6))).deletingPathExtension().lastPathComponent }
        else { title = driveFiles.first { "drive:" + $0.id == key }.map { $0.name.replacingOccurrences(of: ".slate", with: "") } ?? "this board" }
        if app?.boards.contains(where: { $0.storage.key == key }) == true {
            let a = NSAlert()
            a.messageText = "“\(title)” is open"
            a.informativeText = "Close its window first."
            a.beginSheetModal(for: window)
            return
        }
        let a = NSAlert()
        a.messageText = "Move “\(title)” to the Trash?"
        a.informativeText = key.hasPrefix("drive:") ? "It goes to the trash in your Google Drive."
            : Library.isInICloud(URL(fileURLWithPath: String(key.dropFirst(6)))) ? "It goes to the Recently Deleted folder in iCloud Drive."
            : "It goes to the Trash on this Mac."
        a.addButton(withTitle: "Move to Trash")
        a.addButton(withTitle: "Cancel")
        a.beginSheetModal(for: window) { response in
            guard response == .alertFirstButtonReturn else { return }
            Library.saveThumb(key, nil)
            if key.hasPrefix("local:") {
                let url = URL(fileURLWithPath: String(key.dropFirst(6)))
                NSWorkspace.shared.recycle([url]) { _, _ in DispatchQueue.main.async { self.render() } }
            } else {
                let id = String(key.dropFirst(6))
                Google.shared.trash(id) { ok in
                    if ok { self.driveFiles.removeAll { $0.id == id } } else { self.error = "Couldn't reach Google Drive." }
                    self.render()
                }
            }
        }
    }
}

// MARK: - app

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    var boards: [Board] = []
    var home: Home?
    let recentMenu = NSMenu(title: "Open Recent")
    private var launched = false
    private var openedAtLaunch = false

    func applicationDidFinishLaunching(_ n: Notification) {
        buildMenu()
        launched = true
        if boards.isEmpty && !openedAtLaunch { showHome(nil) }
        NSApp.activate(ignoringOtherApps: true)
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        openedAtLaunch = true
        for url in urls { open(url) }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag { showHome(nil) }
        return true
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    // Quitting saves every board first.
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if boards.allSatisfy({ !$0.dirty }) { return .terminateNow }
        closeNext()
        return .terminateLater
    }

    private func closeNext() {
        guard let b = boards.first(where: { $0.dirty }) else { NSApp.reply(toApplicationShouldTerminate: true); return }
        b.tryClose { ok in
            if ok { self.closeNext() } else { NSApp.reply(toApplicationShouldTerminate: false) }
        }
    }

    @objc func showHome(_ sender: Any?) {
        if home == nil { home = Home(app: self) }
        home!.show()
    }

    @discardableResult
    func makeBoard(_ storage: Storage, _ data: Data?) -> Board {
        let b = Board(storage: storage, data: data, cascadeFrom: boards.last?.window)
        b.onClose = { [weak self] closed in
            guard let self = self else { return }
            self.boards.removeAll { $0 === closed }
            self.home?.refresh(fromDrive: false)
            // with no boards left, go back to the home screen
            if self.boards.isEmpty && self.launched && !(self.home?.window.isVisible ?? false) { self.showHome(nil) }
        }
        b.onSaved = { [weak self] in self?.home?.refresh(fromDrive: false) }
        boards.append(b)
        home?.window.orderOut(nil)
        return b
    }

    @objc func newBoard(_ sender: Any?) { makeBoard(.none, nil) }

    func open(_ url: URL) {
        let key = Storage.local(url).key
        if let existing = boards.first(where: { $0.storage.key == key }) {
            existing.window.makeKeyAndOrderFront(nil)
            return
        }
        do {
            let data = try Data(contentsOf: url)
            NSDocumentController.shared.noteNewRecentDocumentURL(url)
            makeBoard(.local(url), data)
        } catch {
            let a = NSAlert()
            a.messageText = "Couldn't open \(url.lastPathComponent)"
            a.informativeText = error.localizedDescription
            a.runModal()
        }
    }

    /// Opens a board from the home screen.
    func openKey(_ key: String, done: @escaping () -> Void) {
        if let existing = boards.first(where: { $0.storage.key == key }) {
            existing.window.makeKeyAndOrderFront(nil)
            home?.window.orderOut(nil)
            done()
            return
        }
        if key.hasPrefix("local:") {
            open(URL(fileURLWithPath: String(key.dropFirst(6))))
            done()
            return
        }
        let id = String(key.dropFirst(6))
        Google.shared.download(id) { data in
            done()
            guard let data = data else {
                let a = NSAlert()
                a.messageText = "Couldn't open the board"
                a.informativeText = "Google Drive is not reachable right now."
                a.runModal()
                return
            }
            let name = self.home.flatMap { h in h.driveName(id) } ?? "Board.slate"
            self.makeBoard(.drive(id: id, name: name), data)
        }
    }

    @objc func openBoard(_ sender: Any?) {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [boardType]
        panel.allowsMultipleSelection = true
        if panel.runModal() == .OK { panel.urls.forEach(open) }
    }

    @objc func openRecent(_ sender: NSMenuItem) {
        if let url = sender.representedObject as? URL { open(url) }
    }

    @objc func clearRecent(_ sender: Any?) { NSDocumentController.shared.clearRecentDocuments(nil) }

    func menuNeedsUpdate(_ menu: NSMenu) {
        guard menu === recentMenu else { return }
        menu.removeAllItems()
        for url in NSDocumentController.shared.recentDocumentURLs where FileManager.default.fileExists(atPath: url.path) {
            let it = NSMenuItem(title: url.deletingPathExtension().lastPathComponent, action: #selector(openRecent(_:)), keyEquivalent: "")
            it.representedObject = url
            it.target = self
            menu.addItem(it)
        }
        if menu.items.isEmpty {
            let none = NSMenuItem(title: "No Recent Boards", action: nil, keyEquivalent: "")
            none.isEnabled = false
            menu.addItem(none)
        }
        menu.addItem(.separator())
        let clear = NSMenuItem(title: "Clear Menu", action: #selector(clearRecent(_:)), keyEquivalent: "")
        clear.target = self
        menu.addItem(clear)
    }

    // MARK: menu bar

    private func item(_ title: String, _ action: Selector?, _ key: String = "",
                      _ mods: NSEvent.ModifierFlags = [.command], target: AnyObject? = nil) -> NSMenuItem {
        let it = NSMenuItem(title: title, action: action, keyEquivalent: key)
        it.keyEquivalentModifierMask = mods
        it.target = target
        return it
    }

    private func buildMenu() {
        let main = NSMenu()

        let appItem = NSMenuItem(); main.addItem(appItem)
        let app = NSMenu()
        app.addItem(item("About Slate", #selector(NSApplication.orderFrontStandardAboutPanel(_:))))
        app.addItem(.separator())
        app.addItem(item("Hide Slate", #selector(NSApplication.hide(_:)), "h"))
        app.addItem(item("Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]))
        app.addItem(item("Show All", #selector(NSApplication.unhideAllApplications(_:))))
        app.addItem(.separator())
        app.addItem(item("Quit Slate", #selector(NSApplication.terminate(_:)), "q"))
        appItem.submenu = app

        let fileItem = NSMenuItem(); main.addItem(fileItem)
        let file = NSMenu(title: "File")
        file.addItem(item("New Board", #selector(newBoard(_:)), "n", target: self))
        file.addItem(item("Open…", #selector(openBoard(_:)), "o", target: self))
        let recent = NSMenuItem(title: "Open Recent", action: nil, keyEquivalent: "")
        recentMenu.delegate = self
        recent.submenu = recentMenu
        file.addItem(recent)
        file.addItem(item("All Boards", #selector(showHome(_:)), "h", [.command, .shift], target: self))
        file.addItem(.separator())
        file.addItem(item("Close", #selector(NSWindow.performClose(_:)), "w"))
        file.addItem(item("Save Now", #selector(Board.saveBoard(_:)), "s"))
        file.addItem(item("Save a Copy As…", #selector(Board.saveBoardAs(_:)), "s", [.command, .shift]))
        file.addItem(item("Rename…", #selector(Board.renameBoard(_:))))
        file.addItem(item("Move to Google Drive", #selector(Board.moveToDrive(_:))))
        file.addItem(.separator())
        file.addItem(item("Export as Picture…", #selector(Board.exportPicture(_:)), "e", [.command, .shift]))
        fileItem.submenu = file

        let editItem = NSMenuItem(); main.addItem(editItem)
        let edit = NSMenu(title: "Edit")
        edit.addItem(item("Undo", #selector(Board.boardUndo(_:)), "z"))
        edit.addItem(item("Redo", #selector(Board.boardRedo(_:)), "z", [.command, .shift]))
        edit.addItem(.separator())
        edit.addItem(item("Cut", #selector(Board.boardCut(_:)), "x"))
        edit.addItem(item("Copy", #selector(Board.boardCopy(_:)), "c"))
        edit.addItem(item("Paste", #selector(Board.boardPaste(_:)), "v"))
        edit.addItem(item("Duplicate", #selector(Board.boardDuplicate(_:)), "d"))
        edit.addItem(item("Delete", #selector(Board.boardDelete(_:))))
        edit.addItem(item("Select All", #selector(Board.boardSelectAll(_:)), "a"))
        editItem.submenu = edit

        let toolsItem = NSMenuItem(); main.addItem(toolsItem)
        let tools = NSMenu(title: "Tools")
        for (title, id, key) in [("Select", "select", "V"), ("Move the Board", "hand", "H"), ("Pen", "pen", "P"),
                                 ("Highlighter", "marker", "I"), ("Eraser", "eraser", "E"), ("Line", "line", "L"),
                                 ("Arrow", "arrow", "A"), ("Rectangle", "rect", "R"), ("Ellipse", "ellipse", "O"),
                                 ("Text", "text", "T"), ("Table", "table", "G"), ("Sticky Note", "note", "N")] {
            // the page handles the single-letter keys; the menu names them as a reminder
            let it = item("\(title) (\(key))", #selector(Board.boardTool(_:)))
            it.representedObject = id
            tools.addItem(it)
        }
        toolsItem.submenu = tools

        let viewItem = NSMenuItem(); main.addItem(viewItem)
        let view = NSMenu(title: "View")
        view.addItem(item("Zoom In", #selector(Board.boardZoomIn(_:)), "="))
        view.addItem(item("Zoom Out", #selector(Board.boardZoomOut(_:)), "-"))
        view.addItem(item("Actual Size", #selector(Board.boardActualSize(_:)), "0"))
        view.addItem(item("Show Everything", #selector(Board.boardFit(_:)), "1"))
        view.addItem(.separator())
        view.addItem(item("Change Background", #selector(Board.boardBackground(_:)), "'"))
        view.addItem(.separator())
        view.addItem(item("Enter Full Screen", #selector(NSWindow.toggleFullScreen(_:)), "f", [.command, .control]))
        viewItem.submenu = view

        let winItem = NSMenuItem(); main.addItem(winItem)
        let win = NSMenu(title: "Window")
        win.addItem(item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"))
        win.addItem(item("Zoom", #selector(NSWindow.performZoom(_:))))
        win.addItem(.separator())
        win.addItem(item("Home", #selector(showHome(_:)), target: self))
        win.addItem(item("Bring All to Front", #selector(NSApplication.arrangeInFront(_:))))
        winItem.submenu = win
        NSApp.windowsMenu = win

        let helpItem = NSMenuItem(); main.addItem(helpItem)
        let help = NSMenu(title: "Help")
        help.addItem(item("Slate Shortcuts", #selector(Board.boardHelp(_:)), "/"))
        helpItem.submenu = help
        NSApp.helpMenu = help

        NSApp.mainMenu = main
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
