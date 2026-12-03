package main

import (
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"unsafe"

	"github.com/ebitengine/purego"
	"github.com/wailsapp/wails/v3/pkg/application"
	"golang.org/x/sys/unix"
)

const (
	webkitLoadCommitted        = 2
	webkitFrameLoadInterrupted = 102
	glibDownloadDirectory      = 2
)

var errLinuxAttachmentUnavailable = errors.New("the session attachment is unavailable")

type linuxView struct {
	desktop *desktop
	pending *application.WebviewWindow // hidden until a resource commits as a page or downloads
}

func (v *linuxView) closePending() {
	if w := v.pending; w != nil {
		v.pending = nil
		go application.InvokeAsync(w.Close)
	}
}

func (d *desktop) linuxResource(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && d.base != nil && u.User == nil && u.Scheme == d.base.Scheme &&
		u.Host == d.base.Host && u.RawPath == "" && storedImagePath.MatchString(u.Path)
}

// All native handles and transfer state are confined to the GTK thread. The
// chooser and filesystem operations run outside the WebKit signal callbacks.
type linuxDownloads struct {
	webContext, downloadView, downloadRequest, downloadResponse func(unsafe.Pointer) unsafe.Pointer
	responseURI                                                 func(unsafe.Pointer) string
	responseStatus                                              func(unsafe.Pointer) uint32
	setDestination                                              func(unsafe.Pointer, string)
	cancelDownload                                              func(unsafe.Pointer)
	policyError                                                 func() uint32
	specialDirectory                                            func(int32) string
	getData                                                     func(unsafe.Pointer, string) unsafe.Pointer
	setData                                                     func(unsafe.Pointer, string, unsafe.Pointer)

	started, choose, failed, finished, committed, loadFailed uintptr
	transfers                                                map[unsafe.Pointer]*linuxTransfer
}

type linuxTransfer struct {
	owner     *linuxView
	stage     linuxDownloadStage
	err       error
	cancelled bool
}

type glibError struct {
	domain  uint32
	code    int32
	message *byte
}

func glibString(s *byte) string {
	if s == nil {
		return ""
	}
	n := 0
	for *(*byte)(unsafe.Add(unsafe.Pointer(s), n)) != 0 {
		n++
	}
	return string(unsafe.Slice(s, n))
}

func (g *linuxGTKAPI) bindDownloads(lib uintptr) error {
	for name, fn := range map[string]any{
		"webkit_web_view_get_context":         &g.webContext,
		"webkit_download_get_web_view":        &g.downloadView,
		"webkit_download_get_request":         &g.downloadRequest,
		"webkit_download_get_response":        &g.downloadResponse,
		"webkit_uri_response_get_uri":         &g.responseURI,
		"webkit_uri_response_get_status_code": &g.responseStatus,
		"webkit_download_set_destination":     &g.setDestination,
		"webkit_download_cancel":              &g.cancelDownload,
		"webkit_policy_error_quark":           &g.policyError,
		"g_get_user_special_dir":              &g.specialDirectory,
		"g_object_get_data":                   &g.getData,
		"g_object_set_data":                   &g.setData,
	} {
		symbol, err := purego.Dlsym(lib, name)
		if err != nil {
			return fmt.Errorf("resolve %s: %w", name, err)
		}
		purego.RegisterFunc(fn, symbol)
	}
	return nil
}

func (g *linuxGTKAPI) initDownloadCallbacks() {
	g.transfers = make(map[unsafe.Pointer]*linuxTransfer)
	g.started = purego.NewCallback(g.onDownloadStarted)
	g.choose = purego.NewCallback(g.onDownloadChoice)
	g.failed = purego.NewCallback(func(download unsafe.Pointer, failure *glibError, _ unsafe.Pointer) {
		if t := g.transfers[download]; t != nil && t.err == nil {
			t.err = errors.New(glibString(failure.message))
		}
	})
	g.finished = purego.NewCallback(g.onDownloadFinished)
	g.committed = purego.NewCallback(func(view unsafe.Pointer, event int32, _ unsafe.Pointer) {
		if owner, ok := g.views.Load(view); ok && event == webkitLoadCommitted {
			v := owner.(*linuxView)
			if w := v.pending; w != nil {
				v.pending = nil
				w.Show()
			}
		}
	})
	g.loadFailed = purego.NewCallback(func(view unsafe.Pointer, _ int32, _ *byte, failure *glibError, _ unsafe.Pointer) int32 {
		owner, ok := g.views.Load(view)
		if !ok || owner.(*linuxView).pending == nil {
			return 0
		}
		// WebKit also reports this navigation interruption when it switches
		// the response to a download. Its download signals own that outcome.
		if failure.domain == g.policyError() && failure.code == webkitFrameLoadInterrupted {
			return 1
		}
		v := owner.(*linuxView)
		v.closePending()
		v.desktop.linuxDownloadResult("", errors.New(glibString(failure.message)))
		return 1
	})
}

func (g *linuxGTKAPI) attachDownloads(view unsafe.Pointer, owner *linuxView) bool {
	context := g.webContext(view)
	if context == nil {
		return false
	}
	const hookKey = "vista-native-download-handler"
	if g.getData(context, hookKey) == nil {
		if g.connect(context, "download-started", g.started, nil, 0, 0) == 0 {
			return false
		}
		g.setData(context, hookKey, context)
	}
	return owner.pending == nil || (g.connect(view, "load-changed", g.committed, nil, 0, 0) != 0 &&
		g.connect(view, "load-failed", g.loadFailed, nil, 0, 0) != 0)
}

func (g *linuxGTKAPI) onDownloadStarted(_, download, _ unsafe.Pointer) {
	owner, ok := g.views.Load(g.downloadView(download))
	if !ok {
		g.cancelDownload(download)
		return
	}
	v := owner.(*linuxView)
	request := g.downloadRequest(download)
	if request == nil || !v.desktop.linuxResource(g.uri(request)) || v.desktop.tray.quitting {
		g.cancelDownload(download)
		v.closePending()
		return
	}
	if g.connect(download, "decide-destination", g.choose, nil, 0, 0) == 0 ||
		g.connect(download, "failed", g.failed, nil, 0, 0) == 0 ||
		g.connect(download, "finished", g.finished, nil, 0, 0) == 0 {
		g.cancelDownload(download)
		v.closePending()
		v.desktop.linuxDownloadResult("", errors.New("could not attach the native download handler"))
		return
	}
	g.transfers[download] = &linuxTransfer{owner: v}
}

func (g *linuxGTKAPI) onDownloadChoice(download unsafe.Pointer, filename *byte, _ unsafe.Pointer) int32 {
	t := g.transfers[download]
	if t == nil {
		g.cancelDownload(download)
		return 1
	}
	d := t.owner.desktop
	response := g.downloadResponse(download)
	if response == nil || g.responseStatus(response) != http.StatusOK || !d.linuxResource(g.responseURI(response)) {
		t.err = errLinuxAttachmentUnavailable
		g.cancelDownload(download)
		return 1
	}
	name := filepath.Base(strings.ReplaceAll(glibString(filename), "\\", "/"))
	if name == "." || name == ".." || name == "/" {
		name = "vista-download"
	}
	text := d.linuxDownloadText()
	dialog := d.app.Dialog.SaveFileWithOptions(&application.SaveFileDialogOptions{
		Title: text.choose, Directory: g.specialDirectory(glibDownloadDirectory), Filename: name,
		CanCreateDirectories: true,
	})
	if d.home != nil {
		dialog.AttachToWindow(d.home)
	}
	go func() {
		dest, err := dialog.PromptForSingleSelection()
		var stage linuxDownloadStage
		if err == nil && dest != "" {
			stage, err = stageLinuxDownload(dest)
		}
		application.InvokeAsync(func() {
			// The network can fail while the user is still in the chooser.
			if g.transfers[download] != t {
				stage.cleanup()
				return
			}
			if err != nil || dest == "" || d.tray.quitting {
				stage.cleanup()
				t.err = err
				t.cancelled = err == nil
				g.cancelDownload(download)
				return
			}
			t.stage = stage
			g.setDestination(download, (&url.URL{Scheme: "file", Path: stage.temp}).String())
		})
	}()
	return 1 // Suspend WebKit's transfer until a destination is set or cancelled.
}

func (g *linuxGTKAPI) onDownloadFinished(download, _ unsafe.Pointer) {
	t := g.transfers[download]
	if t == nil {
		return
	}
	delete(g.transfers, download)
	t.owner.closePending()
	go func() {
		saved, err := "", t.err
		if !t.cancelled && err == nil {
			saved, err = t.stage.publish()
		}
		t.stage.cleanup()
		if !t.cancelled {
			t.owner.desktop.linuxDownloadResult(saved, err)
		}
	}()
}

type linuxDownloadStage struct{ temp, final string }

func stageLinuxDownload(final string) (linuxDownloadStage, error) {
	if !filepath.IsAbs(final) {
		return linuxDownloadStage{}, errors.New("expected an absolute save path")
	}
	dir, err := os.MkdirTemp(filepath.Dir(final), ".vista-download-*")
	if err != nil {
		return linuxDownloadStage{}, err
	}
	return linuxDownloadStage{temp: filepath.Join(dir, "file"), final: final}, nil
}

func (s linuxDownloadStage) cleanup() {
	if s.temp != "" {
		_ = os.RemoveAll(filepath.Dir(s.temp))
	}
}

func (s linuxDownloadStage) publish() (string, error) {
	if s.temp == "" {
		return "", errors.New("no complete download to save")
	}
	ext := filepath.Ext(s.final)
	stem := strings.TrimSuffix(s.final, ext)
	for i, dest := 0, s.final; i < 1000; i++ {
		// WebKitGTK may delete its destination on failure. It never receives
		// the final path. Publish without overwriting, even on a late collision.
		err := unix.Renameat2(unix.AT_FDCWD, s.temp, unix.AT_FDCWD, dest, unix.RENAME_NOREPLACE)
		if err == nil {
			return dest, nil
		}
		if !errors.Is(err, os.ErrExist) {
			return "", err
		}
		dest = fmt.Sprintf("%s (%d)%s", stem, i+1, ext)
	}
	return "", errors.New("no unused filename was available")
}

type linuxDownloadText struct{ choose, saved, failed string }

var linuxDownloadLocales = map[string]linuxDownloadText{
	"en":    {"Save attachment", "File saved to:", "Could not save the attachment."},
	"zh-CN": {"保存附件", "文件已保存到：", "无法保存附件。"},
	"zh-TW": {"儲存附件", "檔案已儲存至：", "無法儲存附件。"},
	"ja":    {"添付ファイルを保存", "ファイルの保存先：", "添付ファイルを保存できませんでした。"},
	"ko":    {"첨부 파일 저장", "파일 저장 위치:", "첨부 파일을 저장하지 못했습니다."},
	"fr":    {"Enregistrer la pièce jointe", "Fichier enregistré dans :", "Impossible d’enregistrer la pièce jointe."},
	"de":    {"Anhang speichern", "Datei gespeichert unter:", "Der Anhang konnte nicht gespeichert werden."},
	"es":    {"Guardar archivo adjunto", "Archivo guardado en:", "No se pudo guardar el archivo adjunto."},
	"pt":    {"Salvar anexo", "Arquivo salvo em:", "Não foi possível salvar o anexo."},
	"ru":    {"Сохранить вложение", "Файл сохранён в:", "Не удалось сохранить вложение."},
}

func (d *desktop) linuxDownloadText() linuxDownloadText {
	if text, ok := linuxDownloadLocales[d.presentation.Locale]; ok {
		return text
	}
	return linuxDownloadLocales["en"]
}

func (d *desktop) linuxDownloadResult(saved string, err error) {
	go application.InvokeAsync(func() {
		if d.tray.quitting {
			return
		}
		text := d.linuxDownloadText()
		dialog := d.app.Dialog.Info().SetMessage(text.saved + "\n\n" + saved)
		if err != nil {
			dialog = d.app.Dialog.Error().SetMessage(text.failed + "\n\n" + err.Error())
		}
		// The resource popup is closing and can still be GTK's active window.
		// Keep the notification anchored to the main Vista window instead.
		if d.home != nil {
			if window, ok := d.app.Window.GetByID(d.home.ID()); ok && window == d.home {
				dialog.AttachToWindow(d.home)
			}
		}
		dialog.SetTitle("Vista").Show()
	})
}
