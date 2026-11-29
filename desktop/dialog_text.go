package main

import (
	"fmt"
	"net/url"
)

type trayDialogText struct {
	service, uptime, conversations, active, workers, jobs, memory, model, readFailed, actionFailed string
}

var trayDialogLocales = map[string]trayDialogText{
	"en":    {"Service address", "Uptime", "Open conversations", "Running conversations", "Workers", "Background processes", "Memory", "Default model", "Could not read the Vista service status.", "Could not complete the Vista service operation."},
	"zh-CN": {"服务地址", "运行时长", "打开的会话", "运行中的会话", "工作进程", "后台进程", "内存", "默认模型", "无法读取 Vista 服务状态。", "未能完成 Vista 服务操作。"},
	"zh-TW": {"服務位址", "執行時間", "開啟的對話", "執行中的對話", "工作程序", "背景程序", "記憶體", "預設模型", "無法讀取 Vista 服務狀態。", "未能完成 Vista 服務操作。"},
	"ja":    {"サービスのアドレス", "稼働時間", "開いている会話", "実行中の会話", "ワーカー", "バックグラウンドプロセス", "メモリ", "既定のモデル", "Vista サービスの状態を取得できませんでした。", "Vista サービスの操作を完了できませんでした。"},
	"ko":    {"서비스 주소", "가동 시간", "열린 대화", "실행 중인 대화", "워커", "백그라운드 프로세스", "메모리", "기본 모델", "Vista 서비스 상태를 읽지 못했습니다.", "Vista 서비스 작업을 완료하지 못했습니다."},
	"fr":    {"Adresse du service", "Durée de fonctionnement", "Conversations ouvertes", "Conversations en cours", "Processus de travail", "Processus en arrière-plan", "Mémoire", "Modèle par défaut", "Impossible de lire l’état du service Vista.", "Impossible de terminer l’opération sur le service Vista."},
	"de":    {"Dienstadresse", "Laufzeit", "Offene Unterhaltungen", "Laufende Unterhaltungen", "Arbeitsprozesse", "Hintergrundprozesse", "Speicher", "Standardmodell", "Der Status des Vista-Dienstes konnte nicht gelesen werden.", "Der Vorgang für den Vista-Dienst konnte nicht abgeschlossen werden."},
	"es":    {"Dirección del servicio", "Tiempo de actividad", "Conversaciones abiertas", "Conversaciones en curso", "Procesos de trabajo", "Procesos en segundo plano", "Memoria", "Modelo predeterminado", "No se pudo leer el estado del servicio Vista.", "No se pudo completar la operación del servicio Vista."},
	"pt":    {"Endereço do serviço", "Tempo de atividade", "Conversas abertas", "Conversas em andamento", "Processos de trabalho", "Processos em segundo plano", "Memória", "Modelo predefinido", "Não foi possível ler o estado do serviço Vista.", "Não foi possível concluir a operação do serviço Vista."},
	"ru":    {"Адрес службы", "Время работы", "Открытые диалоги", "Активные диалоги", "Рабочие процессы", "Фоновые процессы", "Память", "Модель по умолчанию", "Не удалось прочитать состояние службы Vista.", "Не удалось завершить операцию службы Vista."},
}

func (d *desktop) dialogText() trayDialogText {
	if t, ok := trayDialogLocales[d.presentation.Locale]; ok {
		return t
	}
	return trayDialogLocales["en"]
}

func (t trayDialogText) status(base *url.URL, s serviceStatus) string {
	return fmt.Sprintf("%s: %s\nVista %s · %s\nPID: %d   %s: %d s\n%s: %d   %s: %d\n%s: %d   %s: %d\n%s: %.1f MiB\n%s: %s", t.service, base, s.Version, s.HostOS, s.PID, t.uptime, s.Uptime, t.conversations, s.Sessions.Open, t.active, s.Sessions.Running, t.workers, s.Sessions.Workers, t.jobs, s.Jobs, t.memory, float64(s.Memory.RSS)/(1<<20), t.model, s.DefaultModel)
}
