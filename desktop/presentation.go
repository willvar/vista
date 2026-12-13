package main

import (
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

const localePath = "/__vista_desktop_locale/"

// More than this many identical scrims are visually indistinguishable.
const maxChromeScrims = 16

type presentationReport struct {
	appearance, mode string
	scrims           int
	working          bool
}

func parsePresentationReport(query string) (r presentationReport, ok bool) {
	query, mode, hasMode := strings.Cut(query, "&mode=")
	query, working, hasWork := strings.Cut(query, "&working=")
	query, layers, hasLayers := strings.Cut(query, "&scrims=")
	switch query {
	case "":
		return r, !hasMode && !hasWork && !hasLayers
	case "appearance=light", "appearance=dark":
		r.appearance = strings.TrimPrefix(query, "appearance=")
	default:
		return r, false
	}
	if hasLayers {
		n, err := strconv.Atoi(layers)
		if err != nil || n < 0 || n > maxChromeScrims || strconv.Itoa(n) != layers {
			return r, false
		}
		r.scrims = n
	}
	if hasWork {
		if working != "0" && working != "1" {
			return r, false
		}
		r.working = working == "1"
	}
	if hasMode {
		if mode != "system" && mode != r.appearance {
			return r, false
		}
		r.mode = mode
	}
	return r, true
}

type presentation struct {
	Width, Height int
	Maximised     bool
	Locale        string
	TrayMode      string `json:",omitempty"` // Remember the choice, not the resolved system colour.
}

func loadPresentation(path string) (p presentation) {
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()
	if json.NewDecoder(io.LimitReader(f, 4096)).Decode(&p) != nil {
		return presentation{}
	}
	return
}

func (p presentation) options(opts application.WebviewWindowOptions) application.WebviewWindowOptions {
	if p.Width >= 320 && p.Height >= 240 && p.Width <= 8192 && p.Height <= 8192 {
		opts.Width, opts.Height = p.Width, p.Height
	}
	if p.Maximised {
		opts.StartState = application.WindowStateMaximised
	}
	return opts
}

func (d *desktop) presentationOptions() application.WebviewWindowOptions {
	opts := windowOptions()
	if d.home == nil {
		return d.presentation.options(opts)
	}
	return opts
}

func (d *desktop) recordWindow(w *application.WebviewWindow) {
	if w == nil || w != d.home || !w.IsVisible() || w.IsMinimised() || w.IsFullscreen() {
		return
	}
	d.presentation.Maximised = w.IsMaximised()
	if !d.presentation.Maximised {
		d.presentation.Width, d.presentation.Height = w.Size()
	}
}

func (d *desktop) recordWindowEvents(w *application.WebviewWindow) {
	for _, event := range []events.WindowEventType{events.Common.WindowDidResize, events.Common.WindowMaximise, events.Common.WindowUnMaximise} {
		w.OnWindowEvent(event, func(*application.WindowEvent) { application.InvokeAsync(func() { d.recordWindow(w) }) })
	}
}

func (d *desktop) savePresentation() {
	if d.presentationPath == "" || d.presentation == d.savedPresentation {
		return
	}
	if err := writePresentation(d.presentationPath, d.presentation); err != nil {
		d.app.Logger.Warn("Could not save desktop presentation", "error", err)
		return
	}
	d.savedPresentation = d.presentation
}

func writePresentation(path string, p presentation) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".presentation-")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if err := json.NewEncoder(f).Encode(p); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}

type trayLabels struct{ open, status, restart, stop, yes, no, restartQuestion, stopQuestion string }

var trayLocales = map[string]trayLabels{
	"en":    {"Open Vista", "Status", "Restart", "Stop Vista Service", "Yes", "No", "Restart the connected Vista service? Running work and background processes may be interrupted.", "Stop the connected Vista service? Running work and background processes may be interrupted."},
	"zh-CN": {"打开 Vista", "状态", "重启", "停止 Vista 服务", "是", "否", "重启当前连接的 Vista 服务？正在执行的任务和后台进程可能中断。", "停止当前连接的 Vista 服务？正在执行的任务和后台进程可能中断。"},
	"zh-TW": {"開啟 Vista", "狀態", "重新啟動", "停止 Vista 服務", "是", "否", "重新啟動目前連線的 Vista 服務？執行中的工作和背景程序可能中斷。", "停止目前連線的 Vista 服務？執行中的工作和背景程序可能中斷。"},
	"ja":    {"Vista を開く", "状態", "再起動", "Vista サービスを停止", "はい", "いいえ", "接続中の Vista サービスを再起動しますか？実行中の作業やバックグラウンドプロセスが中断される場合があります。", "接続中の Vista サービスを停止しますか？実行中の作業やバックグラウンドプロセスが中断される場合があります。"},
	"ko":    {"Vista 열기", "상태", "다시 시작", "Vista 서비스 중지", "예", "아니요", "연결된 Vista 서비스를 다시 시작할까요? 실행 중인 작업과 백그라운드 프로세스가 중단될 수 있습니다.", "연결된 Vista 서비스를 중지할까요? 실행 중인 작업과 백그라운드 프로세스가 중단될 수 있습니다."},
	"fr":    {"Ouvrir Vista", "État", "Redémarrer", "Arrêter le service Vista", "Oui", "Non", "Redémarrer le service Vista connecté ? Les tâches et processus en cours peuvent être interrompus.", "Arrêter le service Vista connecté ? Les tâches et processus en cours peuvent être interrompus."},
	"de":    {"Vista öffnen", "Status", "Neu starten", "Vista-Dienst stoppen", "Ja", "Nein", "Den verbundenen Vista-Dienst neu starten? Laufende Aufgaben und Hintergrundprozesse können unterbrochen werden.", "Den verbundenen Vista-Dienst stoppen? Laufende Aufgaben und Hintergrundprozesse können unterbrochen werden."},
	"es":    {"Abrir Vista", "Estado", "Reiniciar", "Detener el servicio de Vista", "Sí", "No", "¿Reiniciar el servicio Vista conectado? Se pueden interrumpir las tareas y los procesos en segundo plano.", "¿Detener el servicio Vista conectado? Se pueden interrumpir las tareas y los procesos en segundo plano."},
	"pt":    {"Abrir Vista", "Estado", "Reiniciar", "Parar o serviço Vista", "Sim", "Não", "Reiniciar o serviço Vista conectado? Tarefas e processos em segundo plano podem ser interrompidos.", "Parar o serviço Vista conectado? Tarefas e processos em segundo plano podem ser interrompidos."},
	"ru":    {"Открыть Vista", "Состояние", "Перезапустить", "Остановить службу Vista", "Да", "Нет", "Перезапустить подключённую службу Vista? Выполняемые задачи и фоновые процессы могут быть прерваны.", "Остановить подключённую службу Vista? Выполняемые задачи и фоновые процессы могут быть прерваны."},
}

func trayLanguage(catalog string) string {
	switch catalog {
	case "zh-HK", "zh-MO":
		return "zh-TW"
	case "zh-SG", "zh-MY":
		return "zh-CN"
	case "en-GB":
		return "en"
	case "de-CH":
		return "de"
	case "es-419":
		return "es"
	case "pt-BR", "pt-PT":
		return "pt"
	}
	if _, ok := trayLocales[catalog]; ok {
		return catalog
	}
	return ""
}

func (d *desktop) labels() trayLabels {
	if t, ok := trayLocales[d.presentation.Locale]; ok {
		return t
	}
	return trayLocales["en"]
}

func (d *desktop) applyPresentation(lang string, report presentationReport) {
	previous := d.presentation
	d.setTrayLanguage(lang)
	if report.mode != "" {
		d.presentation.TrayMode = report.mode
		d.setTrayDark(report.appearance == "dark")
	}
	if d.setChromeAppearance != nil && report.appearance != "" {
		d.setChromeAppearance(report.appearance == "dark", report.scrims, report.working)
	}
	if previous != d.presentation {
		d.savePresentation()
	}
}

func (d *desktop) setTrayLanguage(lang string) {
	if lang == d.presentation.Locale {
		return
	}
	d.presentation.Locale = lang
	if d.tray.menu != nil {
		t := d.labels()
		for i, label := range []string{t.open, t.status, t.restart, t.stop} {
			if item := d.tray.labels[i]; item != nil {
				item.SetLabel(label)
			}
		}
		if d.tray.icon != nil {
			// Linux exports a separate D-Bus menu snapshot. Reattach the
			// changed menu so the tray publishes the updated labels.
			d.tray.icon.SetMenu(d.tray.menu)
		}
	}
}
