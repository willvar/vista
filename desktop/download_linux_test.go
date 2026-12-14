package main

import (
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"
	"unsafe"

	"github.com/ebitengine/purego"
	"github.com/wailsapp/wails/v3/pkg/application"
)

const (
	testGTKAttachment       = "/api/sessions/native-test/resources/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	testGTKInline           = "/api/sessions/native-test/resources/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	testGTKUnavailable      = "/api/sessions/native-test/resources/cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
	testGTKMissingPage      = "/api/sessions/native-test/resources/dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
	nativeAttachmentName    = "preview.ipa"
	nativeAttachmentPayload = "Vista native download fixture"
)

func nativeDownloadFixture(w http.ResponseWriter, r *http.Request) bool {
	switch r.URL.Path {
	case testGTKAttachment, testGTKUnavailable:
		w.Header().Set("Content-Type", "application/zip")
		w.Header().Set("Content-Disposition", "attachment; filename="+nativeAttachmentName)
		if r.URL.Path == testGTKUnavailable {
			w.WriteHeader(http.StatusNotFound)
		}
		fmt.Fprint(w, nativeAttachmentPayload)
	case testGTKMissingPage:
		http.Error(w, "resource not found", http.StatusNotFound)
	case testGTKInline:
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprint(w, "<p>Inline resource</p>")
	default:
		return false
	}
	return true
}

func verifyGTKDownloads(d *desktop) error {
	// Drive Wails' real GTK dialogs in the private desktop session. No mock
	// chooser, replacement transfer function, or host downloads directory.
	lib, err := purego.Dlopen("libgtk-3.so.0", purego.RTLD_NOW|purego.RTLD_LOCAL)
	if err != nil {
		return err
	}
	defer purego.Dlclose(lib)
	var windows func() *gtkList
	var title func(unsafe.Pointer) string
	var visible func(unsafe.Pointer) int32
	var response func(unsafe.Pointer, int32)
	var dialogType func() uintptr
	var transientFor func(unsafe.Pointer) unsafe.Pointer
	var filename func(unsafe.Pointer) unsafe.Pointer
	var free func(unsafe.Pointer)
	for name, fn := range map[string]any{
		"gtk_window_list_toplevels":     &windows,
		"gtk_window_get_title":          &title,
		"gtk_window_get_transient_for":  &transientFor,
		"gtk_widget_get_visible":        &visible,
		"gtk_dialog_response":           &response,
		"gtk_dialog_get_type":           &dialogType,
		"gtk_file_chooser_get_filename": &filename,
		"g_free":                        &free,
	} {
		purego.RegisterLibFunc(fn, lib, name)
	}
	g, err := linuxGTK()
	if err != nil {
		return err
	}
	const accept, cancel, closeDialog = -3, -6, -7
	wait := func(label string, ready func() bool) error {
		for end := time.Now().Add(4 * time.Second); time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
			if application.InvokeSyncWithResult(ready) {
				return nil
			}
		}
		return fmt.Errorf("native download: %s", label)
	}
	windowCount := func() int {
		n := 0
		for _, w := range d.app.Window.GetAll() {
			if w.IsVisible() {
				n++
			}
		}
		return n
	}
	var saveTitle, dir string
	application.InvokeSync(func() {
		saveTitle = d.linuxDownloadText().choose
		dir = g.specialDirectory(glibDownloadDirectory)
	})
	root := os.Getenv("XDG_CONFIG_HOME")
	if dir != root {
		return fmt.Errorf("native download test directory %q is not isolated under %q", dir, root)
	}
	dest := filepath.Join(dir, nativeAttachmentName)
	alternate := filepath.Join(dir, "preview (1).ipa")
	if err := os.WriteFile(dest, []byte("pre-existing file"), 0600); err != nil {
		return err
	}
	respond := func(want string, answer int32, verifyPath bool) func() bool {
		return func() bool {
			all := windows()
			defer g.freeList(all)
			for w := all; w != nil; w = w.next {
				if visible(w.data) == 0 || g.isA(w.data, dialogType()) == 0 || title(w.data) != want {
					continue
				}
				if windowCount() != 1 {
					return false
				}
				// A notice must outlive the resource popup it describes.
				if want == "Vista" && transientFor(w.data) != d.home.NativeWindow() {
					return false
				}
				if verifyPath {
					p := filename(w.data)
					if p == nil {
						return false
					}
					actual := glibString((*byte)(p))
					free(p)
					if actual != dest {
						return false
					}
				}
				response(w.data, answer)
				return true
			}
			return false
		}
	}
	settled := func() bool {
		if len(d.app.Window.GetAll()) != 1 || len(g.transfers) != 0 {
			return false
		}
		all := windows()
		defer g.freeList(all)
		for w := all; w != nil; w = w.next {
			if visible(w.data) != 0 && g.isA(w.data, dialogType()) != 0 && title(w.data) == "Vista" {
				return false
			}
		}
		return true
	}
	open := func(path string) {
		application.InvokeSync(func() { d.navigate(d.base.String()+path, true, true) })
	}
	open(testGTKAttachment)
	if err := wait("no native Save dialog without a second visible window", respond(saveTitle, accept, true)); err != nil {
		return err
	}
	if err := wait("no download completion notice", respond("Vista", closeDialog, false)); err != nil {
		return err
	}
	if err := wait("completed download did not dispose of the dialog and pending window", settled); err != nil {
		return err
	}
	for file, expected := range map[string]string{dest: "pre-existing file", alternate: nativeAttachmentPayload} {
		b, err := os.ReadFile(file)
		if err != nil || string(b) != expected {
			return fmt.Errorf("native download contents %q: %q (%v)", file, b, err)
		}
	}
	open(testGTKAttachment)
	if err := wait("no Save dialog to cancel", respond(saveTitle, cancel, true)); err != nil {
		return err
	}
	if err := wait("cancel did not dispose of the pending popup", func() bool {
		return len(d.app.Window.GetAll()) == 1 && len(g.transfers) == 0
	}); err != nil {
		return err
	}
	for _, pattern := range []string{"preview (2).ipa", ".vista-download-*"} {
		if paths, _ := filepath.Glob(filepath.Join(dir, pattern)); len(paths) != 0 {
			return fmt.Errorf("download left %v", paths)
		}
	}
	for _, unavailable := range []string{testGTKUnavailable, testGTKMissingPage} {
		open(unavailable)
		if err := wait("no download error notice for "+unavailable, respond("Vista", closeDialog, false)); err != nil {
			return err
		}
		// The next request must not match or respond to this dialog while
		// GTK is still unwinding its modal loop.
		if err := wait("download error did not dispose of the dialog and pending window", settled); err != nil {
			return err
		}
	}
	open(testGTKInline)
	if err := wait("inline resource did not open as a page", func() bool { return windowCount() == 2 }); err != nil {
		return err
	}
	for _, w := range d.app.Window.GetAll() {
		if w != d.home && w.IsVisible() {
			return verifyGTKWindowFrame(w, false)
		}
	}
	return errors.New("inline resource window disappeared")
}

func TestLinuxDownloadStagesWithoutOverwrite(t *testing.T) {
	root := t.TempDir()
	dest := filepath.Join(root, "report.txt")
	// An unrelated process can create the file after the chooser returns.
	stage, err := stageLinuxDownload(dest)
	if err != nil {
		t.Fatal(err)
	}
	defer stage.cleanup()
	if err := os.WriteFile(stage.temp, []byte("download"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dest, []byte("existing"), 0600); err != nil {
		t.Fatal(err)
	}
	got, err := stage.publish()
	if want := filepath.Join(root, "report (1).txt"); err != nil || got != want {
		t.Fatalf("publish: %q, %v; want %q", got, err, want)
	}
	if b, err := os.ReadFile(dest); err != nil || string(b) != "existing" {
		t.Fatalf("old file: %q, %v", b, err)
	}
	if b, err := os.ReadFile(got); err != nil || string(b) != "download" {
		t.Fatalf("new file: %q, %v", b, err)
	}
	if _, err := os.Stat(stage.temp); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("staged file remains: %v", err)
	}
}
