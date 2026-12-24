// Google sign-in and Google Drive for Slate.
//
// Sign-in uses OAuth for installed apps: the browser opens Google's page, Google sends the
// browser back to a one-time server on 127.0.0.1, and the code is exchanged with PKCE.
// Slate only asks for drive.file, so it can see the boards it made and nothing else in Drive.
// The refresh token is kept in the macOS Keychain.

import Cocoa
import CryptoKit
import Network
import Security

let driveMime = "application/vnd.slate.board+json"

struct GoogleError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

final class Google {
    static let shared = Google()

    private(set) var clientID: String?
    private var clientSecret: String?
    private var accessToken: String?
    private var expiry = Date.distantPast
    private var listener: NWListener?
    private let service = "local.slate.google"

    var configured: Bool { clientID != nil }
    var signedIn: Bool { email != nil && refreshToken != nil }
    var email: String? { UserDefaults.standard.string(forKey: "googleEmail") }

    init() {
        // google.json is added by build.sh from the SLATE_GOOGLE_CLIENT_ID / _SECRET settings.
        if let url = Bundle.main.url(forResource: "google", withExtension: "json"),
           let data = try? Data(contentsOf: url),
           let obj = try? JSONSerialization.jsonObject(with: data) as? [String: String],
           let id = obj["client_id"], !id.isEmpty {
            clientID = id
            clientSecret = obj["client_secret"]
        }
    }

    // MARK: keychain

    private var refreshToken: String? {
        get {
            let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                                    kSecAttrAccount as String: "refresh", kSecReturnData as String: true,
                                    kSecMatchLimit as String: kSecMatchLimitOne]
            var out: AnyObject?
            guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
            return String(data: data, encoding: .utf8)
        }
        set {
            let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                                    kSecAttrAccount as String: "refresh"]
            SecItemDelete(q as CFDictionary)
            guard let v = newValue else { return }
            var add = q
            add[kSecValueData as String] = Data(v.utf8)
            SecItemAdd(add as CFDictionary, nil)
        }
    }

    // MARK: sign in / out

    func signIn(_ done: @escaping (Error?) -> Void) {
        guard let clientID = clientID else { done(GoogleError(message: "No Google client ID in this build.")); return }
        listener?.cancel()
        let verifier = Google.randomString(64)
        let challenge = Google.base64url(Data(SHA256.hash(data: Data(verifier.utf8))))
        let state = Google.randomString(24)

        let params = NWParameters.tcp
        params.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
        guard let listener = try? NWListener(using: params) else { done(GoogleError(message: "Couldn't start sign-in.")); return }
        self.listener = listener
        var finished = false
        let finish: (Error?) -> Void = { err in
            if finished { return }
            finished = true
            listener.cancel()
            NSApp.activate(ignoringOtherApps: true)
            done(err)
        }

        listener.stateUpdateHandler = { st in
            switch st {
            case .ready:
                guard let port = listener.port?.rawValue else { finish(GoogleError(message: "Couldn't start sign-in.")); return }
                let redirect = "http://127.0.0.1:\(port)"
                var c = URLComponents(string: "https://accounts.google.com/o/oauth2/v2/auth")!
                c.queryItems = [
                    URLQueryItem(name: "client_id", value: clientID),
                    URLQueryItem(name: "redirect_uri", value: redirect),
                    URLQueryItem(name: "response_type", value: "code"),
                    URLQueryItem(name: "scope", value: "openid email https://www.googleapis.com/auth/drive.file"),
                    URLQueryItem(name: "code_challenge", value: challenge),
                    URLQueryItem(name: "code_challenge_method", value: "S256"),
                    URLQueryItem(name: "state", value: state),
                    URLQueryItem(name: "access_type", value: "offline"),
                    URLQueryItem(name: "prompt", value: "consent select_account"),
                ]
                NSWorkspace.shared.open(c.url!)
            case .failed(let e):
                finish(e)
            default: break
            }
        }

        listener.newConnectionHandler = { conn in
            conn.start(queue: .main)
            conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, _, _ in
                let text = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
                let path = text.split(separator: " ").dropFirst().first.map(String.init) ?? "/"
                let items = URLComponents(string: "http://127.0.0.1" + path)?.queryItems ?? []
                let value = { (name: String) in items.first { $0.name == name }?.value }
                let code = value("code"), error = value("error")
                guard code != nil || error != nil else {
                    Google.respond(conn, status: "404 Not Found", body: "")
                    return
                }
                let ok = code != nil && value("state") == state
                Google.respond(conn, status: "200 OK", body: ok
                    ? "<h2>You're signed in to Slate.</h2><p>You can close this tab and go back to the app.</p>"
                    : "<h2>Sign-in didn't finish.</h2><p>You can close this tab and try again from Slate.</p>")
                guard ok, let code = code else { finish(GoogleError(message: "Sign-in was cancelled.")); return }
                self.token(form: ["code": code, "grant_type": "authorization_code", "redirect_uri": "http://127.0.0.1:\(listener.port?.rawValue ?? 0)",
                                  "code_verifier": verifier]) { json, err in
                    guard let json = json, let refresh = json["refresh_token"] as? String else {
                        finish(err ?? GoogleError(message: "Google didn't return a sign-in token.")); return
                    }
                    self.refreshToken = refresh
                    if let idToken = json["id_token"] as? String, let mail = Google.email(fromIDToken: idToken) {
                        UserDefaults.standard.set(mail, forKey: "googleEmail")
                    } else {
                        UserDefaults.standard.set("Google account", forKey: "googleEmail")
                    }
                    finish(nil)
                }
            }
        }
        listener.start(queue: .main)
        // Give up if the browser never comes back.
        DispatchQueue.main.asyncAfter(deadline: .now() + 300) { finish(GoogleError(message: "Sign-in timed out.")) }
    }

    func signOut() {
        if let t = refreshToken {
            var r = URLRequest(url: URL(string: "https://oauth2.googleapis.com/revoke?token=\(Google.formEncode(t))")!)
            r.httpMethod = "POST"
            URLSession.shared.dataTask(with: r).resume()
        }
        refreshToken = nil
        accessToken = nil
        UserDefaults.standard.removeObject(forKey: "googleEmail")
    }

    private static func respond(_ conn: NWConnection, status: String, body: String) {
        let html = "<!doctype html><meta charset=utf-8><title>Slate</title><body style=\"font:15px -apple-system,sans-serif;"
            + "max-width:420px;margin:80px auto;color:#1f2328\">\(body)</body>"
        let resp = "HTTP/1.1 \(status)\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: \(html.utf8.count)\r\nConnection: close\r\n\r\n\(html)"
        conn.send(content: Data(resp.utf8), completion: .contentProcessed { _ in conn.cancel() })
    }

    // MARK: tokens

    private func token(form: [String: String], _ done: @escaping ([String: Any]?, Error?) -> Void) {
        var f = form
        f["client_id"] = clientID
        if let s = clientSecret { f["client_secret"] = s }
        var r = URLRequest(url: URL(string: "https://oauth2.googleapis.com/token")!)
        r.httpMethod = "POST"
        r.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        r.httpBody = Data(f.map { "\($0.key)=\(Google.formEncode($0.value))" }.joined(separator: "&").utf8)
        URLSession.shared.dataTask(with: r) { data, _, err in
            let json = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            DispatchQueue.main.async {
                if let json = json, let access = json["access_token"] as? String {
                    self.accessToken = access
                    self.expiry = Date().addingTimeInterval((json["expires_in"] as? Double ?? 3600) - 60)
                    done(json, nil)
                } else {
                    let msg = (json?["error_description"] as? String) ?? err?.localizedDescription ?? "Google sign-in failed."
                    done(nil, GoogleError(message: msg))
                }
            }
        }.resume()
    }

    private func withToken(_ done: @escaping (String?) -> Void) {
        if let t = accessToken, Date() < expiry { done(t); return }
        guard let refresh = refreshToken else { done(nil); return }
        token(form: ["refresh_token": refresh, "grant_type": "refresh_token"]) { json, _ in
            done(json?["access_token"] as? String)
        }
    }

    /// Sends an authorized request; done runs on the main queue with (body, HTTP status). Status 0 means offline or signed out.
    func send(_ request: URLRequest, _ done: @escaping (Data?, Int) -> Void) {
        withToken { token in
            guard let token = token else { done(nil, 0); return }
            var r = request
            r.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            URLSession.shared.dataTask(with: r) { data, resp, _ in
                let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
                DispatchQueue.main.async { done(data, status) }
            }.resume()
        }
    }

    // MARK: Drive

    struct DriveFile {
        let id: String
        let name: String
        let modified: Date?
        let thumbnailLink: String?
    }

    func list(_ done: @escaping ([DriveFile]?) -> Void) {
        var c = URLComponents(string: "https://www.googleapis.com/drive/v3/files")!
        c.queryItems = [
            URLQueryItem(name: "q", value: "mimeType='\(driveMime)' and trashed=false"),
            URLQueryItem(name: "fields", value: "files(id,name,modifiedTime,thumbnailLink)"),
            URLQueryItem(name: "orderBy", value: "modifiedTime desc"),
            URLQueryItem(name: "pageSize", value: "200"),
            URLQueryItem(name: "spaces", value: "drive"),
        ]
        send(URLRequest(url: c.url!)) { data, status in
            guard status == 200, let data = data,
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let files = json["files"] as? [[String: Any]] else { done(nil); return }
            let iso = ISO8601DateFormatter()
            iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            done(files.compactMap { f in
                guard let id = f["id"] as? String, let name = f["name"] as? String else { return nil }
                return DriveFile(id: id, name: name, modified: (f["modifiedTime"] as? String).flatMap(iso.date(from:)),
                                 thumbnailLink: f["thumbnailLink"] as? String)
            })
        }
    }

    func download(_ id: String, _ done: @escaping (Data?) -> Void) {
        send(URLRequest(url: URL(string: "https://www.googleapis.com/drive/v3/files/\(id)?alt=media")!)) { data, status in
            done(status == 200 ? data : nil)
        }
    }

    /// Creates (id == nil) or updates a board file. done gets the file id, or nil if it failed.
    func upload(id: String?, name: String?, body: Data, thumbnail: Data?, _ done: @escaping (String?) -> Void) {
        var meta: [String: Any] = [:]
        if let name = name { meta["name"] = name }
        if id == nil { meta["mimeType"] = driveMime }
        if let t = thumbnail {
            meta["contentHints"] = ["thumbnail": ["image": Google.base64url(t), "mimeType": "image/png"]]
        }
        let boundary = "slate-" + Google.randomString(16)
        var data = Data()
        data.append(Data("--\(boundary)\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n".utf8))
        data.append(try! JSONSerialization.data(withJSONObject: meta))
        data.append(Data("\r\n--\(boundary)\r\nContent-Type: application/json\r\n\r\n".utf8))
        data.append(body)
        data.append(Data("\r\n--\(boundary)--\r\n".utf8))

        let base = "https://www.googleapis.com/upload/drive/v3/files"
        var r = URLRequest(url: URL(string: id == nil ? "\(base)?uploadType=multipart&fields=id" : "\(base)/\(id!)?uploadType=multipart&fields=id")!)
        r.httpMethod = id == nil ? "POST" : "PATCH"
        r.setValue("multipart/related; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        r.httpBody = data
        send(r) { data, status in
            guard status == 200, let data = data,
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { done(nil); return }
            done(json["id"] as? String)
        }
    }

    func rename(_ id: String, to name: String, _ done: @escaping (Bool) -> Void) {
        patch(id, ["name": name], done)
    }

    func trash(_ id: String, _ done: @escaping (Bool) -> Void) {
        patch(id, ["trashed": true], done)
    }

    private func patch(_ id: String, _ meta: [String: Any], _ done: @escaping (Bool) -> Void) {
        var r = URLRequest(url: URL(string: "https://www.googleapis.com/drive/v3/files/\(id)")!)
        r.httpMethod = "PATCH"
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.httpBody = try? JSONSerialization.data(withJSONObject: meta)
        send(r) { _, status in done(status == 200) }
    }

    func fetch(_ link: String, _ done: @escaping (Data?) -> Void) {
        guard let url = URL(string: link) else { done(nil); return }
        send(URLRequest(url: url)) { data, status in done(status == 200 ? data : nil) }
    }

    // MARK: helpers

    static func randomString(_ n: Int) -> String {
        let chars = Array("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~")
        var g = SystemRandomNumberGenerator()
        return String((0..<n).map { _ in chars[Int(g.next() % UInt64(chars.count))] })
    }

    static func base64url(_ d: Data) -> String {
        d.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    static func formEncode(_ s: String) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        return s.addingPercentEncoding(withAllowedCharacters: allowed) ?? s
    }

    static func email(fromIDToken t: String) -> String? {
        let parts = t.split(separator: ".")
        guard parts.count >= 2 else { return nil }
        var b = String(parts[1]).replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while b.count % 4 != 0 { b += "=" }
        guard let data = Data(base64Encoded: b),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        return json["email"] as? String
    }
}
