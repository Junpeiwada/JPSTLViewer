import UniformTypeIdentifiers
import AppKit
import WebKit

let formats = ["3mf","glb","stl","step","stp","iges","igs"]
let smoke = CommandLine.arguments.dropFirst().first == "--smoke"

final class Viewer: NSObject, NSApplicationDelegate, WKURLSchemeHandler, WKScriptMessageHandler {
    let window = NSWindow(contentRect: NSMakeRect(0,0,1160,800),
                          styleMask: [.titled,.closable,.resizable,.miniaturizable],
                          backing: .buffered, defer: false)
    let status = NSTextField(labelWithString: "モデルを開いて「指示」で描き込めます")
    let imageButton = NSButton()
    let textButton = NSButton()
    var web: WKWebView!
    var file: URL?
    let clipboard = smoke ? NSPasteboard.withUniqueName() : NSPasteboard.general
    var png: Data?
    var note: String?
    var lastChange: Date?

    func applicationWillFinishLaunching(_ notification: Notification) {
        let bar = NSMenu()
        NSApp.mainMenu = bar
        for (title, items) in [
            ("JPSTLViewer",[("終了",#selector(NSApplication.terminate(_:)),"q")]),
            ("ファイル",[("開く…",#selector(choose),"o"),("閉じる",#selector(NSWindow.performClose(_:)),"w")]),
            ("編集",[("取り消す",Selector(("undo:")),"z"),("カット",#selector(NSText.cut(_:)),"x"),
                     ("コピー",#selector(NSText.copy(_:)),"c"),("ペースト",#selector(NSText.paste(_:)),"v"),
                     ("すべて選択",#selector(NSText.selectAll(_:)),"a")])
        ] {
            let menu = NSMenu(title:title)
            bar.addItem(withTitle:title, action:nil, keyEquivalent:"").submenu = menu
            for (label,action,key) in items { menu.addItem(withTitle:label, action:action, keyEquivalent:key) }
        }
        let config = WKWebViewConfiguration()
        config.setURLSchemeHandler(self, forURLScheme:"jpviewer")
        config.userContentController.add(self, name:"viewer")
        web = WKWebView(frame:.zero, configuration:config)
        let row = NSStackView()
        row.spacing = 10
        row.edgeInsets = NSEdgeInsets(top:8,left:14,bottom:8,right:14)
        status.lineBreakMode = .byTruncatingTail
        status.setContentCompressionResistancePriority(.defaultLow, for:.horizontal)
        status.setContentHuggingPriority(.defaultLow, for:.horizontal)
        row.addArrangedSubview(status)
        for (button,label,action) in [(imageButton,"画像をコピー",#selector(copyImage)),
                                      (textButton,"指示をコピー",#selector(copyNote))] {
            button.title = label
            button.target = self
            button.action = action
            button.bezelStyle = .rounded
            button.isEnabled = false
            row.addArrangedSubview(button)
        }
        row.addArrangedSubview(NSButton(title:"ChatGPT を開く", target:self, action:#selector(chat)))
        let root = NSView()
        window.contentView = root
        for view in [web!,row] {
            view.translatesAutoresizingMaskIntoConstraints = false
            root.addSubview(view)
            view.leadingAnchor.constraint(equalTo:root.leadingAnchor).isActive = true
            view.trailingAnchor.constraint(equalTo:root.trailingAnchor).isActive = true
        }
        NSLayoutConstraint.activate([web.topAnchor.constraint(equalTo:root.topAnchor),
            web.bottomAnchor.constraint(equalTo:row.topAnchor), row.bottomAnchor.constraint(equalTo:root.bottomAnchor)])
        window.title = "JPSTLViewer"
        window.minSize = NSSize(width:820,height:520)
        window.isReleasedWhenClosed = false
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps:true)
        if smoke {
            guard CommandLine.arguments.count > 2 else { exit(1) }
            DispatchQueue.main.asyncAfter(deadline:.now()+35) { print("timeout"); exit(2) }
            show(URL(fileURLWithPath:CommandLine.arguments[2]))
        }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        if file == nil { choose() }
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender:NSApplication) -> Bool { true }
    func application(_ application:NSApplication, open urls:[URL]) {
        if let url = urls.first { show(url) }
    }
    @objc func choose() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = formats.compactMap { UTType(filenameExtension:$0) }
        panel.beginSheetModal(for:window) { result in
            if result == .OK, let url = panel.url { self.show(url) }
        }
    }
    func show(_ url:URL) {
        guard url.isFileURL, formats.contains(url.pathExtension.lowercased()) else {
            status.stringValue = "未対応の形式です"; return
        }
        web.stopLoading()
        file = url
        window.title = url.lastPathComponent + " — JPSTLViewer"
        window.representedURL = url
        png = nil
        note = nil
        imageButton.isEnabled = false
        textButton.isEnabled = false
        status.stringValue = "読み込み中…"
        lastChange = modified()
        web.load(URLRequest(url:URL(string:"jpviewer://local/index.html")!,cachePolicy:.reloadIgnoringLocalCacheData))
    }
    func modified() -> Date? {
        guard let file else { return nil }
        return try? URL(fileURLWithPath:file.path).resourceValues(forKeys:[.contentModificationDateKey]).contentModificationDate
    }
    func applicationDidBecomeActive(_ notification:Notification) {
        if let date = modified(), date != lastChange {
            lastChange = date
            web.evaluateJavaScript("window.dispatchEvent(new Event('modelchange'))")
        }
    }

    // Only bundled resources and the explicitly selected file are readable.
    func webView(_ webView:WKWebView, start task:WKURLSchemeTask) {
        guard let url = task.request.url, url.host == "local", let file else {
            task.didFailWithError(URLError(.badURL)); return
        }
        do {
            let path = String(url.path.dropFirst())
            var data:Data
            let types = ["js":"text/javascript","html":"text/html","css":"text/css","wasm":"application/wasm"]
            let mime = types[url.pathExtension] ?? "application/octet-stream"
            switch path {
            case "filename": data = Data(file.lastPathComponent.utf8)
            case "model": data = try Data(contentsOf:file, options:.mappedIfSafe)
            default:
                guard ["index.html","webview.css","webview.js","bridge.js",
                       "occt/occt-import-js.js","occt/occt-import-js.wasm",
                       "decoders/draco_wasm_wrapper.js","decoders/draco_decoder.wasm",
                       "decoders/basis_transcoder.js","decoders/basis_transcoder.wasm"].contains(path)
                else { throw URLError(.noPermissionsToReadFile) }
                data = try Data(contentsOf:Bundle.main.resourceURL!.appendingPathComponent(path))
                if path == "index.html", ["step","stp","igs","iges","glb"].contains(file.pathExtension.lowercased()) {
                    data = Data(String(decoding:data,as:UTF8.self).replacingOccurrences(of:"'wasm-unsafe-eval'",with:"'unsafe-eval'").utf8)
                }
            }
            task.didReceive(HTTPURLResponse(url:url,statusCode:200,httpVersion:nil,
                headerFields:["Content-Type":mime,"Cache-Control":"no-store"])!)
            task.didReceive(data)
            task.didFinish()
        } catch { task.didFailWithError(error); status.stringValue = error.localizedDescription }
    }
    func webView(_ webView:WKWebView, stop task:WKURLSchemeTask) {}

    func userContentController(_ controller:WKUserContentController, didReceive message:WKScriptMessage) {
        guard message.frameInfo.isMainFrame, message.frameInfo.request.url?.host == "local",
              let m = message.body as? [String:Any], let type = m["type"] as? String else { return }
        if smoke && type != "share" { print(type,m["message"] ?? "") }
        switch type {
        case "loaded":
            let ok = m["ok"] as? Bool == true
            status.stringValue = ok ? "「指示」→「ChatGPT 用にコピー」で画像と座標を準備" : "モデルを読み込めませんでした"
            if smoke {
                if !ok { exit(3) }
                web.evaluateJavaScript("""
                document.querySelector('#pointBtn').click();
                [...document.querySelectorAll('.pointToolBtn')].find(b=>b.textContent==='ピン').click();
                const canvas = document.querySelector('#view');
                for (const type of ['pointerdown','pointerup']) {
                    canvas.dispatchEvent(new PointerEvent(type,{pointerId:1,button:0,
                        clientX:innerWidth/2,clientY:innerHeight/2,bubbles:true}));
                }
                document.querySelector('.pointSend').click();
                """)
            }
        case "failure": status.stringValue = m["message"] as? String ?? "エラー"
        case "copy": if let text = m["text"] as? String { copy(text) }
        case "share":
            guard let str = m["png"] as? String, let image = Data(base64Encoded:str),
                  let text = m["note"] as? String, let bitmap = NSBitmapImageRep(data:image) else { return }

            png = image
            note = text
            imageButton.isEnabled = true
            textButton.isEnabled = true
            copyImage()
            if smoke {
                print(text,bitmap.pixelsWide,bitmap.pixelsHigh,image.count)
                let imageOK = clipboard.data(forType:.png) == image && image.count > 5000
                copyNote()
                let noteOK = clipboard.string(forType:.string) == text && text.contains("camera:")
                clipboard.releaseGlobally()
                exit(imageOK && noteOK ? 0 : 4)
            }
        default: break
        }
    }
    func copy(_ text:String) {
        clipboard.clearContents()
        clipboard.setString(text, forType:.string)
        status.stringValue = "テキストをコピーしました"
    }
    @objc func copyImage() {
        guard let png else { return }
        clipboard.clearContents()
        clipboard.setData(png, forType:.png)
        status.stringValue = "画像をコピー済み。貼り付けたら「指示をコピー」"
    }
    @objc func copyNote() {
        if let note { copy(note); status.stringValue = "座標付きの指示をコピー済み。ChatGPT に貼り付けてください" }
    }
    @objc func chat() {
        let app = URL(fileURLWithPath:"/Applications/ChatGPT.app")
        guard FileManager.default.fileExists(atPath:app.path) else {
            status.stringValue = "ChatGPT.app が見つかりません"; return
        }
        NSWorkspace.shared.openApplication(at:app, configuration:.init()) { _, error in
            if let error { self.status.stringValue = error.localizedDescription }
        }
    }
}

let app = NSApplication.shared
let delegate = Viewer()
app.setActivationPolicy(.regular)
app.delegate = delegate
app.run()
