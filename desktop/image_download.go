package main

import (
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
)

const imageDownloadPath = "/__vista_desktop_image/"
const imageDownloadLimit = 64 << 20

var storedImagePath = regexp.MustCompile(`^(?:/(?:workspaces|profiles)/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})?/api/sessions/[\w-]{1,128}/(?:resources/[0-9a-f]{64}|messages/[\w-]{1,128}/images/[0-9]{1,6})$`)

var imageSaveText = map[string][2]string{
	"en":    {"Save original image", "Could not save the image."},
	"zh-CN": {"保存原图", "无法保存图片。"},
	"zh-TW": {"儲存原圖", "無法儲存圖片。"},
	"ja":    {"元の画像を保存", "画像を保存できませんでした。"},
	"ko":    {"원본 이미지 저장", "이미지를 저장하지 못했습니다."},
	"fr":    {"Enregistrer l’image originale", "Impossible d’enregistrer l’image."},
	"de":    {"Originalbild speichern", "Das Bild konnte nicht gespeichert werden."},
	"es":    {"Guardar imagen original", "No se pudo guardar la imagen."},
	"pt":    {"Salvar imagem original", "Não foi possível salvar a imagem."},
	"ru":    {"Сохранить исходное изображение", "Не удалось сохранить изображение."},
}

func desktopDownloadSource(base, request *url.URL, token string) (*url.URL, bool) {
	if base == nil || token == "" || request.Path != imageDownloadPath+token || request.Scheme != base.Scheme || request.Host != base.Host || request.Fragment != "" {
		return nil, false
	}
	query, err := url.ParseQuery(request.RawQuery)
	if err != nil || len(query) != 1 || len(query["path"]) != 1 || !storedImagePath.MatchString(query.Get("path")) {
		return nil, false
	}
	return &url.URL{Scheme: base.Scheme, Host: base.Host, Path: query.Get("path")}, true
}

func (d *desktop) downloadImage(source *url.URL) {
	if d.savingImage || d.tray.quitting {
		return
	}
	d.savingImage = true
	text, ok := imageSaveText[d.presentation.Locale]
	if !ok {
		text = imageSaveText["en"]
	}
	home := d.home
	go func() {
		err := d.saveImage(source, home, text[0])
		application.InvokeAsync(func() {
			d.savingImage = false
			if err != nil && !d.tray.quitting {
				d.app.Dialog.Error().SetTitle("Vista").SetMessage(text[1] + "\n\n" + err.Error()).Show()
			}
		})
	}()
}

func (d *desktop) saveImage(source *url.URL, window *application.WebviewWindow, title string) error {
	// Share the local-only transport and redirect policy, but give a bounded
	// transfer longer than an ordinary status probe. Fetch before opening the dialog.
	client := http.Client{Transport: serviceHTTP.Transport, Timeout: time.Minute, CheckRedirect: serviceHTTP.CheckRedirect}
	reply, err := client.Get(source.String())
	if err != nil {
		return err
	}
	defer reply.Body.Close()
	media, _, _ := mime.ParseMediaType(reply.Header.Get("Content-Type"))
	ext := map[string]string{"image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp", "image/avif": ".avif", "image/bmp": ".bmp", "image/svg+xml": ".svg"}[media]
	if reply.StatusCode != http.StatusOK || ext == "" || reply.ContentLength > imageDownloadLimit {
		return fmt.Errorf("image unavailable (%s, %s)", reply.Status, media)
	}
	image, err := io.ReadAll(io.LimitReader(reply.Body, imageDownloadLimit+1))
	if err != nil {
		return err
	}
	if len(image) == 0 || len(image) > imageDownloadLimit {
		return errors.New("invalid image download size")
	}
	dialog := d.app.Dialog.SaveFile().SetMessage(title).SetFilename("vista-image" + ext).CanCreateDirectories(true)
	if window != nil {
		dialog.AttachToWindow(window)
	}
	dest, err := dialog.PromptForSingleSelection()
	if err != nil || dest == "" {
		return err
	}
	return saveImageFile(dest, image)
}

func saveImageFile(dest string, image []byte) error {
	f, err := os.CreateTemp(filepath.Dir(dest), ".vista-image-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = f.Write(image)
	if err = errors.Join(err, f.Close()); err != nil {
		return err
	}
	return os.Rename(f.Name(), dest)
}
