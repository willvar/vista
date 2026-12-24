package web

import (
	"crypto/sha256"
	_ "embed"
	"encoding/base64"
	"strings"
)

//go:embed src/ui/htmlReply.css
var replyStyles string

//go:embed src/ui/htmlReplySelection.js
var replySelection string

//go:embed src/ui/htmlReplyFrame.js
var staticReplyScript string

//go:embed src/ui/htmlInteractiveFrame.js
var interactiveReplyScript string

type ReplyFrame struct {
	Document string
	Scripts  string
}

// The hosted viewer uses the same bridge and styles as the browser's srcdoc.
// It contains no reply markup, and can be served without opening a workspace.
func replyFrame(bridge string, interactive bool) ReplyFrame {
	script := strings.NewReplacer("\r\n", "\n", "\r", "\n").Replace(replySelection + "\n;\n" + bridge)
	digest := sha256.Sum256([]byte(script))
	policy := "script-src 'sha256-" + base64.StdEncoding.EncodeToString(digest[:]) + "'; script-src-attr 'none'"
	if interactive {
		policy = "script-src 'unsafe-inline'"
	}
	document := `<!doctype html><html><head><meta charset="utf-8">` +
		`<meta http-equiv="x-dns-prefetch-control" content="off"><meta name="viewport" content="width=device-width,initial-scale=1">` +
		`<style>` + replyStyles + `</style></head><body><main id="vista-reply-content"></main><script>` + script + `</script></body></html>`
	return ReplyFrame{Document: document, Scripts: policy}
}

var (
	StaticReplyFrame      = replyFrame(staticReplyScript, false)
	InteractiveReplyFrame = replyFrame(interactiveReplyScript, true)
)
