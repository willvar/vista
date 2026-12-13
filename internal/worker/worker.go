package worker

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"sync"
	"syscall"
	"time"

	"github.com/google/uuid"

	"vista/internal/agent"
	"vista/internal/appdirs"
	"vista/internal/mcphost"
	modelcfg "vista/internal/model"
	"vista/internal/network"
	"vista/internal/platform"
	"vista/internal/provider"
	"vista/internal/resources"
	"vista/internal/store"
	"vista/internal/tools"
	"vista/internal/workerproto"
)

// Run serves the worker IPC stream until its input closes.
func Run() error {
	// A Server crash can close the reply pipe before SIGTERM or stdin EOF
	// completes cleanup. Let stdout writes return EPIPE instead of killing the
	// Worker before it can stop its descendants. Do not treat other broken pipes
	// as shutdown signals or have executed tools inherit an ignored SIGPIPE.
	brokenPipe := make(chan os.Signal, 1)
	signal.Notify(brokenPipe, syscall.SIGPIPE)
	defer signal.Stop(brokenPipe)

	if mib, err := strconv.ParseInt(os.Getenv("VISTA_WORKER_MEMORY_MIB"), 10, 64); err == nil && mib >= 128 {
		setMemoryLimit(mib << 20)
	}
	configDir, err := appdirs.Config()
	if err != nil {
		return err
	}
	network.SetConfigDir(configDir)
	defer func() {
		if err := platform.KillSessionDescendants(os.Getpid()); err != nil && !errors.Is(err, platform.ErrUnsupported) {
			log.Printf("Worker descendant cleanup: %v", err)
		}
	}()
	terminated := make(chan os.Signal, 1)
	signal.Notify(terminated, syscall.SIGTERM)
	defer signal.Stop(terminated)
	signalDone := make(chan struct{})
	defer close(signalDone)
	go func() {
		select {
		case <-terminated:
			_ = platform.KillSessionDescendants(os.Getpid())
			os.Exit(1)
		case <-signalDone:
		}
	}()
	return runIO(context.Background(), configDir, os.Stdin, os.Stdout, true)
}

// RunInProcess uses the same IPC protocol without signals, environment or
// process-wide memory limit changes inside the application process.
func RunInProcess(ctx context.Context, configDir string, commands io.Reader, results io.Writer) error {
	ctx = network.WithConfigDir(appdirs.WithConfigDir(ctx, configDir), configDir)
	return runIO(ctx, configDir, commands, results, false)
}

func runIO(parent context.Context, configDir string, commands io.Reader, results io.Writer, process bool) (runErr error) {
	var deviceDir string
	if process {
		var err error
		deviceDir, err = appdirs.DeviceConfig()
		if err != nil {
			return err
		}
	}
	if _, err := fmt.Fprintln(results, "READY"); err != nil {
		return err
	}
	input := json.NewDecoder(commands)
	var outputMu sync.Mutex
	emit := func(result workerproto.Result) error {
		outputMu.Lock()
		defer outputMu.Unlock()
		return writeResult(results, result)
	}
	var ackMu sync.Mutex
	pendingAcks := map[string]chan workerproto.Command{}
	awaitAck := func(ctx context.Context, result workerproto.Result) (workerproto.Command, error) {
		ackID := uuid.NewString()
		pending := make(chan workerproto.Command, 1)
		ackMu.Lock()
		pendingAcks[ackID] = pending
		ackMu.Unlock()
		result.AckID = ackID
		if err := emit(result); err != nil {
			ackMu.Lock()
			delete(pendingAcks, ackID)
			ackMu.Unlock()
			return workerproto.Command{}, err
		}
		select {
		case ack := <-pending:
			if ack.Error != "" {
				return workerproto.Command{}, errors.New(ack.Error)
			}
			return ack, ctx.Err()
		case <-ctx.Done():
			ackMu.Lock()
			delete(pendingAcks, ackID)
			ackMu.Unlock()
			if result.Kind == "session_action" {
				_ = emit(workerproto.Result{Kind: "session_action_withdraw", RunID: result.RunID, AckID: ackID})
			}
			return workerproto.Command{}, ctx.Err()
		}
	}
	emitPersisted := func(ctx context.Context, result workerproto.Result) error {
		_, err := awaitAck(ctx, result)
		return err
	}
	sessionCtx, cancelSession := context.WithCancel(parent)
	defer cancelSession()
	sessionCtx = provider.WithUsageRecorder(sessionCtx, func(id string, tokens *int64) {
		// The IPC reader persists frames in order before processing run completion.
		// Reporting does not depend on an uncancelled foreground request.
		_ = emit(workerproto.Result{Kind: "token_usage", TokenUsage: &workerproto.TokenUsage{ID: id, Tokens: tokens}})
	})
	sessionCtx = provider.WithCallUsageRecorder(sessionCtx, func(sample modelcfg.CallUsage) {
		_ = emit(workerproto.Result{Kind: "call_usage", CallUsage: &sample})
	})
	sessionCtx = mcphost.WithEndpointResolver(sessionCtx, func(ctx context.Context) (workerproto.MCPHost, error) {
		ack, err := awaitAck(ctx, workerproto.Result{Kind: "mcp_host"})
		return ack.MCPHost, err
	})
	sessionCtx = provider.WithCredentialResolver(sessionCtx, func(ctx context.Context, model modelcfg.Model) (modelcfg.Model, error) {
		request := &workerproto.CredentialRequest{Key: model.Key, Ref: model.CredentialRef, Network: model.Network}
		if deadline, ok := ctx.Deadline(); ok {
			request.Deadline = deadline.UnixMilli()
		}
		ack, err := awaitAck(ctx, workerproto.Result{Kind: "model_credentials", Credential: request})
		return ack.Model, err
	})
	var agents *agent.Session
	sessionCtx = agent.WithRuntimeSource(sessionCtx, agent.RuntimeSource{Changed: func() <-chan struct{} { return agents.Changed() }, Poll: func(ctx context.Context, runID, taskID string) ([]workerproto.RuntimeEvent, error) {
		ack, err := awaitAck(ctx, workerproto.Result{RunID: runID, TaskID: taskID, Kind: "runtime_poll"})
		return ack.RuntimeEvents, err
	}})
	sessionCtx = agent.WithSessionActionRequester(sessionCtx, func(ctx context.Context, result workerproto.Result) (*workerproto.SessionActionResult, error) {
		ack, err := awaitAck(ctx, result)
		return ack.SessionActionResult, err
	})
	agents = agent.NewSession(sessionCtx)
	jobs := tools.NewBackgroundManager(func(ctx context.Context, job tools.BackgroundJob) error {
		job.Error = workerproto.TextPreview(job.Error, workerproto.MaxErrorBytes)
		result := workerproto.Result{RunID: job.RunID, Kind: "job", Status: job.Status, TaskID: job.TaskID, ParentTaskID: job.ParentTaskID, Job: &workerproto.JobProgress{Change: job.Change, WarnAt: job.WarnAt, WarnedAt: job.WarnedAt, DeadlineRevision: job.DeadlineRevision, StartedAt: job.StartedAt, ExpiresAt: job.ExpiresAt, Signal: job.Signal, TerminationReason: job.TerminationReason, CallID: job.CallID, TaskID: job.TaskID, ParentTaskID: job.ParentTaskID, ID: job.ID, Directory: job.Directory, Command: job.Command, OutputPath: job.OutputPath, Bytes: job.Bytes, ExitCode: job.ExitCode, Complete: job.Complete, Error: job.Error}}
		if job.Status == "starting" || job.Change != "" {
			if err := emitPersisted(ctx, result); err != nil {
				return err
			}
		} else if err := emit(result); err != nil {
			return err
		}
		if job.Status != "starting" && job.Status != "running" || job.Change == "warning" {
			recipient := job.TaskID
			if recipient == "" {
				recipient = "main"
			}
			content, _ := json.Marshal(map[string]any{"jobId": job.ID, "command": workerproto.TextPreview(job.Command, 4096), "exitCode": job.ExitCode, "terminationReason": job.TerminationReason, "error": job.Error, "bytes": job.Bytes, "expiresAt": job.ExpiresAt, "warnAt": job.WarnAt, "warnedAt": job.WarnedAt, "hint": "Read saved output with read_tool_output using jobId."})
			event := workerproto.RuntimeEvent{ID: job.RunID + ":job:" + job.ID, RunID: job.RunID, Recipient: recipient, Kind: "job", SourceID: job.ID, Status: job.Status, Content: string(content), Output: &workerproto.OutputRef{OutputPath: job.OutputPath, Bytes: job.Bytes}}
			if job.Change == "warning" {
				event.Kind, event.Status, event.DeadlineRevision = "job_warning", "running", job.DeadlineRevision
				event.ID = fmt.Sprintf("%s:job_warning:%s:%d", job.RunID, job.ID, job.DeadlineRevision)
			}
			return emitPersisted(sessionCtx, workerproto.Result{RunID: job.RunID, Kind: "runtime_event", RuntimeEvent: &event})
		}
		return nil
	})
	if value := os.Getenv("VISTA_BACKGROUND_JOBS_LIMIT"); process && value != "" {
		limit, err := strconv.Atoi(value)
		if err != nil {
			return errors.New("invalid background job limit")
		}
		if err := jobs.SetLimit(limit); err != nil {
			return err
		}
	}
	defer jobs.Close()
	if process {
		done := make(chan struct{})
		defer close(done)
		go func() {
			ticker := time.NewTicker(time.Second)
			defer ticker.Stop()
			for {
				if limit := workerMemoryLimit.Load(); limit > 0 && platform.RSS() > limit {
					log.Printf("Worker memory limit exceeded")
					os.Exit(1)
				}
				var memory runtime.MemStats
				runtime.ReadMemStats(&memory)
				_ = emit(workerproto.Result{Kind: "metrics", Metrics: &workerproto.Metrics{HeapBytes: memory.HeapAlloc, HeapObjects: memory.HeapObjects, HeapInuseBytes: memory.HeapInuse, HeapIdleBytes: memory.HeapIdle, HeapReleasedBytes: memory.HeapReleased, StackInuseBytes: memory.StackInuse, OtherSysBytes: memory.OtherSys, SysBytes: memory.Sys, GCCount: memory.NumGC, RSSBytes: platform.RSS(), PeakRSSBytes: platform.PeakRSS(), TotalAllocBytes: memory.TotalAlloc, Goroutines: runtime.NumGoroutine(), SampledAt: time.Now().UTC().Format(time.RFC3339)}})
				select {
				case <-done:
					return
				case <-ticker.C:
				}
			}
		}()
	}
	var rpcMu sync.Mutex
	rpcCancels := map[string]context.CancelFunc{}
	var rpcJobs sync.WaitGroup
	defer func() { cancelSession(); rpcJobs.Wait() }()
	var activeMu sync.Mutex
	activeID := ""
	var activeCancel context.CancelFunc
	activeDone := make(chan struct{})
	close(activeDone)
	defer func() {
		cancelSession()
		activeMu.Lock()
		if activeCancel != nil {
			activeCancel()
		}
		finish := activeDone
		activeMu.Unlock()
		if !process {
			// The server must not close the workspace's store while an in-process
			// run still uses it. The pipe owner unblocks any pending writes.
			<-finish
			agents.Close()
			return
		}
		closed := make(chan struct{})
		go func() {
			<-finish
			agents.Close()
			close(closed)
		}()
		select {
		case <-closed:
		case <-time.After(5 * time.Second):
			if runErr == nil {
				runErr = errors.New("worker execution did not stop within five seconds")
			}
		}
	}()
	for {
		var command workerproto.Command
		if err := input.Decode(&command); err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			return fmt.Errorf("invalid worker command: %w", err)
		}
		promptLimit := workerproto.MaxPromptBytes
		if command.TaskID == "" && (command.Action == "" || command.Action == "run" || command.Action == "resume") {
			promptLimit = workerproto.MaxInlineUserBytes
		}
		if command.RunID == "" && command.Action != "ack" || len(command.Prompt) > promptLimit {
			return errors.New("invalid worker command fields")
		}
		for _, image := range command.Images {
			if !resources.ValidHash(image.Hash) || image.Bytes <= 0 || image.Bytes > store.MaxImageBytes {
				return errors.New("invalid worker image size")
			}
		}
		for _, message := range command.History {
			for _, image := range message.Images {
				if !resources.ValidHash(image.Hash) || image.Bytes <= 0 || image.Bytes > store.MaxImageBytes {
					return errors.New("invalid worker history image size")
				}
			}
		}
		if command.Action == "ack" {
			if command.AckID == "" || len(command.AckID) > 64 {
				return errors.New("invalid worker acknowledgment")
			}
			ackMu.Lock()
			if pending := pendingAcks[command.AckID]; pending != nil {
				delete(pendingAcks, command.AckID)
				pending <- command
			}
			ackMu.Unlock()
			continue
		}
		if command.Action == "limits" {
			if process {
				setMemoryLimit(command.MemoryLimit)
			}
			if command.BackgroundJobsLimit != 0 {
				if err := jobs.SetLimit(command.BackgroundJobsLimit); err != nil {
					return err
				}
			}
			continue
		}
		if command.Action == "wake" {
			agents.Wake()
			continue
		}
		if command.Action == "cancel_rpc" {
			rpcMu.Lock()
			if cancel := rpcCancels[command.RPCID]; cancel != nil {
				cancel()
			}
			rpcMu.Unlock()
			continue
		}
		if command.Action == "import_resource" || command.Action == "title" {
			if command.RPCID == "" || len(command.RPCID) > 64 || !filepath.IsAbs(command.ResourcePath) && command.Action == "import_resource" {
				return errors.New("invalid worker RPC")
			}
			rpcCtx, rpcCancel := context.WithCancel(sessionCtx)
			rpcMu.Lock()
			rpcCancels[command.RPCID] = rpcCancel
			rpcMu.Unlock()
			rpcJobs.Go(func() {
				defer rpcCancel()
				defer func() { rpcMu.Lock(); delete(rpcCancels, command.RPCID); rpcMu.Unlock() }()
				result := workerproto.Result{Kind: "rpc", RPCID: command.RPCID, RunID: command.RunID, Status: "succeeded"}
				var err error
				if command.Action == "import_resource" {
					result.Resource, err = importResource(rpcCtx, command, func(ctx context.Context, result workerproto.Result) error {
						if result.Kind == "resource_import" {
							return emitPersisted(sessionCtx, result)
						}
						return emitPersisted(ctx, result)
					})
				} else {
					result.Content, err = resourceTitle(rpcCtx, command, emitPersisted, emit)
				}
				if err != nil {
					result.Status = "failed"
					result.Content = err.Error()
				}
				result.Content = workerproto.TextPreview(result.Content, workerproto.MaxPromptBytes)
				_ = emit(result)
			})
			continue
		}
		if command.Action == "cancel" {
			activeMu.Lock()
			if activeID == command.RunID && activeCancel != nil {
				activeCancel()
			}
			activeMu.Unlock()
			continue
		}
		if command.Action == "stop_job" {
			if command.JobID == "" {
				return errors.New("missing background job ID")
			}
			_ = jobs.Stop(command.JobID)
			continue
		}
		if command.Action == "stop_agent" {
			if command.TaskID == "" || command.TaskID == "main" {
				return errors.New("missing delegated task ID")
			}
			agents.CancelTask(command.RunID, command.TaskID)
			continue
		}
		if command.Action != "" && command.Action != "run" && command.Action != "compact" && command.Action != "resume" {
			return errors.New("invalid worker action")
		}
		activeMu.Lock()
		if activeID != "" {
			previous := activeDone
			activeMu.Unlock()
			<-previous
			activeMu.Lock()
			if activeID != "" {
				activeMu.Unlock()
				return errors.New("worker received overlapping runs")
			}
		}
		var runCtx context.Context
		var cancel context.CancelFunc
		if command.DeadlineUnixMilli > 0 {
			runCtx, cancel = context.WithDeadline(sessionCtx, time.UnixMilli(command.DeadlineUnixMilli))
		} else {
			runCtx, cancel = context.WithCancel(sessionCtx)
		}
		activeID = command.RunID
		activeCancel = cancel
		activeDone = make(chan struct{})
		runDone := activeDone
		activeMu.Unlock()
		go func(command workerproto.Command) {
			defer close(runDone)
			defer cancel()
			if process {
				catalogDir := configDir
				// A workspace without its own download uses the device catalog.
				if configDir != deviceDir {
					if _, err := os.Stat(provider.OMPCatalogPath(configDir)); errors.Is(err, os.ErrNotExist) {
						catalogDir = deviceDir
					}
				}
				if err := provider.LoadOMPCatalog(catalogDir); err != nil {
					log.Printf("Worker retaining current OMP catalog: %v", err)
				}
			}
			var fullTurn int32
			var fullBytes int
			var pending *workerproto.PendingReply
			nextInput := func(reply *workerproto.CompletedReply) (*workerproto.Command, error) {
				ack, err := awaitAck(runCtx, workerproto.Result{RunID: command.RunID, Kind: "input_poll", Reply: reply})
				return ack.Input, err
			}
			emitForRun := func(result workerproto.Result) error {
				if result.Kind == "model_complete" {
					fullTurn, fullBytes = result.Turn, result.FullBytes
					return nil
				}
				if result.Kind == "question" {
					pending = result.Pending
					return nil
				}
				needsAck := result.Kind == "media_admission" || result.Kind == "resource_import" || result.Kind == "checklist" || result.Kind == "context_notice" || result.Kind == "model_history" ||
					result.Kind == "runtime_event" || result.Kind == "runtime_delivered" || result.Kind == "reply_checkpoint" ||
					(result.Kind == "tool" || result.Kind == "artifact") && result.Status == "started" ||
					result.Kind == "agent_task"
				if !needsAck {
					return emit(result)
				}
				ackCtx := agents.TaskContext(result.RunID, result.TaskID, runCtx)
				if result.Kind == "resource_import" {
					if err := sessionCtx.Err(); err != nil {
						return err
					}
					ackCtx = sessionCtx
				}
				if result.Kind == "model_history" || result.Kind == "runtime_event" || result.Kind == "runtime_delivered" || result.Kind == "reply_checkpoint" || result.Kind == "agent_task" && result.Task != nil && result.Task.Status != "started" {
					// Canceled runs still commit completed model/tool history and
					// terminal reports while the Session's IPC connection is alive.
					if sessionCtx.Err() != nil {
						return emit(result)
					} // IPC input is closing; no ACK can arrive.
					ackCtx = sessionCtx
				}
				return emitPersisted(ackCtx, result)
			}
			result := workerproto.Result{RunID: command.RunID, Status: "succeeded"}
			switch {
			case command.Model.Provider == "":
				result.Status = "failed"
				result.Content = "No model is configured. Connect a model in Settings before sending a message. No task was performed."
			case provider.SupportsProtocol(command.Model.Provider):
				var content string
				var err error
				if command.Action == "compact" {
					err = agent.CompactSession(runCtx, command, emitForRun)
				} else {
					content, err = agents.Run(runCtx, command, emitForRun, nextInput, jobs)
				}
				if err != nil {
					if runCtx.Err() != nil {
						result.Status = "interrupted"
						result.Content = "Cancelled by user"
					} else {
						result.Status = "failed"
						result.Content = "Agent run failed: " + err.Error()
					}
				} else {
					result.Content = content
					result.Turn, result.FullBytes = fullTurn, fullBytes
					result.Pending = pending
				}
			default:
				result.Status = "failed"
				result.Content = "Unsupported model provider"
			}
			if runCtx.Err() != nil {
				result.Status = "interrupted"
				result.Content = "Cancelled by user"
				if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
					result.Content = "Execution reached its time limit"
				}
			}
			if result.Status != "succeeded" {
				result.Content = workerproto.TextPreview(result.Content, workerproto.MaxPromptBytes)
				result.Turn, result.FullBytes = 0, 0
				result.Pending = nil
			}
			if command.Action == "compact" {
				result.Kind = "compaction_finished"
			}
			if err := emit(result); err != nil {
				log.Printf("Worker result write failed: %v", err)
			}
			activeMu.Lock()
			activeID = ""
			activeCancel = nil
			activeMu.Unlock()
		}(command)
	}
	return nil
}
