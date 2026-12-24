# Google client for Slate

Done once by whoever publishes Slate. People who download the app don't need any of this.

1. In the [Google Cloud console](https://console.cloud.google.com), create a project and enable the **Google Drive API**.
2. Under **Google Auth Platform**, fill in the app name and a contact email, choose **External**, add the scopes `.../auth/drive.file`, `openid` and `email`, and publish the app. `drive.file` is a non-sensitive scope, so Google doesn't need to review it.
3. Under **Clients**, create a client of type **Desktop app**.
4. Add the ID and secret to the GitHub repository as the Actions secrets `SLATE_GOOGLE_CLIENT_ID` and `SLATE_GOOGLE_CLIENT_SECRET`. For a local build, put them in `macos/google.json` instead (it's ignored by git):

   ```json
   {"client_id": "....apps.googleusercontent.com", "client_secret": "GOCSPX-..."}
   ```

For desktop apps Google doesn't treat the client secret as secret, since it ships inside the app anyway. Each user's sign-in token stays in their own Mac's Keychain.
