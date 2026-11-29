package agent

import (
	"testing"

	"vista/internal/provider"
	"vista/internal/workerproto"
)

func TestRequiredBackgroundExitRegistrationOrder(t *testing.T) {
	for _, exitFirst := range []bool{false, true} {
		m := newRuntimeMailbox()
		event := workerproto.RuntimeEvent{ID: "run:job:id", RunID: "run", Recipient: "main", Kind: "job", SourceID: "id", Status: "succeeded"}
		if exitFirst {
			m.acknowledge("run", event)
		}
		m.requireJob("run", "main", "id")
		m.acknowledge("other", event) // a different run can consume a late detached exit
		m.acknowledge("run", workerproto.RuntimeEvent{ID: "run:job_warning:id:1", Kind: "job_warning"})
		tools, jobs := m.pendingKinds("run", "main")
		_, childJobs := m.pendingKinds("run", "main/child")
		_, otherJobs := m.pendingKinds("other", "main")
		if tools || jobs == exitFirst || childJobs || otherJobs {
			t.Fatalf("wrong dependency after registration, exitFirst=%v", exitFirst)
		}
		m.acknowledge("run", event)
		if tools, jobs := m.pendingKinds("run", "main"); tools || jobs {
			t.Fatal("terminal event did not release the dependency")
		}
	}
}

func TestRequiredBackgroundDetachedOwnerRetainsDependency(t *testing.T) {
	m := newRuntimeMailbox()
	m.requireJob("run", "main/child", "id")
	m.finishRun("run", false, false)
	if !m.jobRequired("run", "main/child", "id") {
		t.Fatal("foreground completion removed a detached child's job dependency")
	}
	m.finishRun("run", false, true)
	if m.jobRequired("run", "main/child", "id") {
		t.Fatal("completed run retained a job dependency")
	}
}

func TestRunningJobReadRecognizesOnlyTailPolling(t *testing.T) {
	read := func(arguments, result string) runningJobRead {
		return readRunningJob([]provider.ToolCall{scriptedToolCall("read", "read_tool_output", arguments)}, []provider.ChatMessage{{Content: result}})
	}
	a := `{"jobId":"job","nextOffset":16,"availableBytes":16,"job":{"status":"running"}}`
	b := `{"jobId":"job","nextOffset":20,"availableBytes":20,"job":{"status":"running"}}`
	tail := read(`{"jobId":"job","offset":0}`, a)
	if tail.id != "job" || tail != read(`{"jobId":"job","offset":16}`, b) {
		t.Fatal("log growth changed the poll identity")
	}
	if read(`{"jobId":"job","limit":4}`, `{"jobId":"job","nextOffset":4,"availableBytes":16,"job":{"status":"running"}}`).id != "" {
		t.Fatal("pagination treated as polling")
	}
	if read(`{"jobId":"job","pattern":"failure"}`, a) == read(`{"jobId":"job","pattern":"warning"}`, a) {
		t.Fatal("different diagnostics treated as repeat polling")
	}
}
