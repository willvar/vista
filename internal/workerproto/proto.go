package workerproto

import (
	modelcfg "vista/internal/model"
	"vista/internal/network"
	"vista/internal/question"
	"vista/internal/resources"
)

const DefaultNetworkPreviewBytes = 50 << 10

// Frames are newline-delimited JSON on a dedicated Worker stdin/stdout pipe.
// Result frames have a byte limit; command fields are validated after decoding.
type Command struct {
	Generation            []modelcfg.GenerationTarget `json:"generation,omitempty"`
	Network               network.Policy              `json:"network"`
	RuntimeEvents         []RuntimeEvent              `json:"runtimeEvents,omitempty"`
	SessionActionResult   *SessionActionResult        `json:"sessionActionResult,omitempty"`
	ProjectRules          []ProjectRule               `json:"projectRules,omitempty"`
	MCPHost               MCPHost                     `json:"mcpHost,omitzero"`
	RPCID                 string                      `json:"rpcId,omitempty"`
	ResourcePath          string                      `json:"resourcePath,omitempty"`
	ResourceName          string                      `json:"resourceName,omitempty"`
	ResourceReservation   string                      `json:"resourceReservation,omitempty"`
	ResourceReferenceOnly bool                        `json:"resourceReferenceOnly,omitempty"`
	ResourceType          string                      `json:"resourceType,omitempty"`
	MemoryLimit           int64                       `json:"memoryLimit,omitempty"`
	BackgroundJobsLimit   int                         `json:"backgroundJobsLimit,omitempty"`
	Debug                 bool                        `json:"debug,omitempty"`
	TaskID                string                      `json:"taskId,omitempty"`
	ParentTaskID          string                      `json:"parentTaskId,omitempty"`
	Join                  string                      `json:"join,omitempty"`
	Action                string                      `json:"action,omitempty"`
	AckID                 string                      `json:"ackId,omitempty"`
	Input                 *Command                    `json:"input,omitempty"`
	Error                 string                      `json:"error,omitempty"`
	JobID                 string                      `json:"jobId,omitempty"`
	SessionID             string                      `json:"sessionId,omitempty"`
	MessageSequence       int64                       `json:"messageSequence,omitempty"`
	InputID               string                      `json:"inputId,omitempty"`
	RunID                 string                      `json:"runId"`
	Prompt                string                      `json:"prompt"`
	ReplyLanguage         string                      `json:"replyLanguage,omitempty"`
	QuestionCallID        string                      `json:"questionCallId,omitempty"`
	Images                []Image                     `json:"images,omitempty"`
	Model                 modelcfg.Model              `json:"model"`
	History               []Message                   `json:"history,omitempty"`
	MCPServers            []MCPServer                 `json:"mcpServers,omitempty"`
	SearchProviders       []SearchProvider            `json:"searchProviders,omitempty"`
	SearchPreviewBytes    int                         `json:"searchPreviewBytes,omitempty"`
	Webfetch              WebfetchConfig              `json:"webfetch,omitzero"`
}

// The private loopback endpoint is sent only over Worker IPC, never public SSE.
type MCPHost struct {
	Managed  bool   `json:"managed,omitempty"`
	Endpoint string `json:"endpoint"`
	Token    string `json:"token"`
}
type WebfetchConfig struct {
	Local          bool     `json:"local,omitempty"`
	Order          []string `json:"order"`
	JinaAPIKey     string   `json:"jinaApiKey,omitempty"`
	DeepSeekAPIKey string   `json:"deepseekApiKey,omitempty"`
	PreviewBytes   int      `json:"previewBytes"`
}
type SearchProvider struct {
	Network  *network.Policy `json:"network,omitempty"`
	Name     string          `json:"name"`
	Endpoint string          `json:"endpoint"`
	APIKey   string          `json:"apiKey,omitempty"`
}
type MCPServer struct {
	Network      *network.Policy   `json:"network,omitempty"`
	ID           string            `json:"id"`
	Disabled     bool              `json:"disabled,omitempty"`
	Name         string            `json:"name"`
	Transport    string            `json:"transport"`
	Command      string            `json:"command,omitempty"`
	Args         []string          `json:"args,omitempty"`
	Directory    string            `json:"directory,omitempty"`
	Endpoint     string            `json:"endpoint,omitempty"`
	Token        string            `json:"token,omitempty"`
	Headers      map[string]string `json:"headers,omitempty"`
	OAuth        bool              `json:"oauth,omitempty"`
	ClientID     string            `json:"clientId,omitempty"`
	ClientSecret string            `json:"clientSecret,omitempty"`
}

type Message struct {
	Role    string  `json:"role"`
	Content string  `json:"content"`
	Images  []Image `json:"images,omitempty"`
}

type Image = resources.Ref

type CredentialRequest struct {
	Network  *network.Policy `json:"network,omitempty"`
	Key      string          `json:"key"`
	Ref      string          `json:"ref"`
	Deadline int64           `json:"deadline,omitempty"`
}

type Result struct {
	ResourceOutput  bool               `json:"resourceOutput,omitempty"`
	ResourceStorage *resources.Stamp   `json:"resourceStorage,omitempty"`
	SessionAction   *SessionAction     `json:"sessionAction,omitempty"`
	RuntimeEvent    *RuntimeEvent      `json:"runtimeEvent,omitempty"`
	RPCID           string             `json:"rpcId,omitempty"`
	Resource        *resources.Ref     `json:"resource,omitempty"`
	DiagnosticID    string             `json:"diagnosticId,omitempty"`
	Credential      *CredentialRequest `json:"credential,omitempty"`
	TaskID          string             `json:"taskId,omitempty"`
	ParentTaskID    string             `json:"parentTaskId,omitempty"`
	Task            *AgentTask         `json:"task,omitempty"`
	RunID           string             `json:"runId"`
	Turn            int32              `json:"turn,omitempty"`
	Depth           int                `json:"depth,omitempty"`
	Purpose         string             `json:"purpose,omitempty"`
	OutputTurn      int32              `json:"outputTurn,omitempty"`
	FullBytes       int                `json:"fullBytes,omitempty"`
	InputID         string             `json:"inputId,omitempty"`
	AckID           string             `json:"ackId,omitempty"`
	Kind            string             `json:"kind,omitempty"`
	Status          string             `json:"status"`
	Content         string             `json:"content"`
	Tool            *ToolProgress      `json:"tool,omitempty"`
	Job             *JobProgress       `json:"job,omitempty"`
	Artifact        *Artifact          `json:"artifact,omitempty"`
	ModelUse        *ModelUse          `json:"modelUse,omitempty"`
	ModelResult     *ModelResult       `json:"modelResult,omitempty"`
	ModelRetry      *ModelRetry        `json:"modelRetry,omitempty"`
	Checklist       *Checklist         `json:"checklist,omitempty"`
	Pending         *PendingReply      `json:"pendingReply,omitempty"`
	Metrics         *Metrics           `json:"metrics,omitempty"`
	Context         *CompactionStatus  `json:"context,omitempty"`
	ContextUsage    *ContextUsage      `json:"contextUsage,omitempty"`
	Checkpoint      *ContextCheckpoint `json:"checkpoint,omitempty"`
	History         *ModelHistory      `json:"history,omitempty"`

	CallUsage  *modelcfg.CallUsage `json:"callUsage,omitempty"`
	TokenUsage *TokenUsage         `json:"tokenUsage,omitempty"`
	Reply      *CompletedReply     `json:"reply,omitempty"`
}

// RuntimeEvent is a bounded notice. Complete reports/output remain at their
// durable references; event identity is stable across IPC retries.
type RuntimeEvent struct {
	ModelOnly        bool       `json:"modelOnly,omitempty"`
	ContentOutput    *OutputRef `json:"contentOutput,omitempty"`
	Resources        []Image    `json:"resources,omitempty"`
	ID               string     `json:"id"`
	RunID            string     `json:"runId"`
	Recipient        string     `json:"recipient"`
	Kind             string     `json:"kind"`
	SourceID         string     `json:"sourceId"`
	Status           string     `json:"status"`
	DeadlineRevision uint64     `json:"deadlineRevision,omitempty"`
	Content          string     `json:"content,omitempty"`
	Output           *OutputRef `json:"output,omitempty"`
}

type ProjectRule struct {
	Path    string `json:"path"`
	SHA256  string `json:"sha256"`
	Content string `json:"content"`
}

// CompletedReply is retained when a user input continues the same execution.
// It is committed before that input so the finished answer keeps its place in
// the conversation, without ending the run or duplicating ordinary final replies.
type CompletedReply struct {
	Turn      int32  `json:"turn"`
	FullBytes int    `json:"fullBytes"`
	Content   string `json:"content"`
}
type PendingReply struct {
	CallID    string              `json:"callId"`
	Kind      string              `json:"kind"`
	Content   string              `json:"content"`
	Questions []question.Question `json:"questions,omitempty"`
}
type Checklist struct {
	Items []ChecklistItem `json:"items"`
}
type ChecklistItem struct {
	Text   string `json:"text"`
	Status string `json:"status"`
}
type ModelUse struct {
	ReasoningEffort string `json:"reasoningEffort,omitempty"`
	Provider        string `json:"provider"`
	ID              string `json:"id"`
	Key             string `json:"key,omitempty"`
	Purpose         string `json:"purpose,omitempty"`
}
type ModelRetry struct {
	Attempt    int    `json:"attempt"`
	MaxRetries int    `json:"maxRetries"`
	RetryAt    string `json:"retryAt,omitempty"`
	Error      string `json:"error,omitempty"`
}
type ModelResult struct {
	Summary                 *SummaryResult `json:"summary,omitempty"`
	Purpose                 string         `json:"purpose,omitempty"`
	ReasoningEffort         string         `json:"reasoningEffort,omitempty"`
	Provider                string         `json:"provider"`
	ID                      string         `json:"id"`
	FinishReason            string         `json:"finishReason"`
	Usage                   *ModelUsage    `json:"usage,omitempty"`
	DurationMS              float64        `json:"durationMs,omitempty"`
	FirstTokenMS            *float64       `json:"firstTokenMs,omitempty"`
	RequestedProcessingTier string         `json:"requestedProcessingTier,omitempty"`
	ActualProcessingTier    string         `json:"actualProcessingTier,omitempty"`
}

// SummaryResult separates provider termination from local validation, without
// storing rejected candidate text or enabling full HTTP diagnostics.
type SummaryResult struct {
	Refinement           bool   `json:"refinement"`
	UpstreamFinishReason string `json:"upstreamFinishReason,omitempty"`
	Validation           string `json:"validation"`
	TextBytes            int    `json:"textBytes"`
	EstimatedTokens      int64  `json:"estimatedTokens"`
	ToolCalls            int    `json:"toolCalls"`
}

type ModelUsage struct {
	CacheReadKnown   *bool  `json:"cacheReadKnown,omitempty"`
	CacheWriteTokens *int64 `json:"cacheWriteTokens,omitempty"`
	InputTokens      int64  `json:"inputTokens"`
	OutputTokens     int64  `json:"outputTokens"`
	CacheReadTokens  int64  `json:"cacheReadTokens"`
	ReasoningTokens  int64  `json:"reasoningTokens"`
}

type Metrics struct {
	HeapBytes         uint64 `json:"heapBytes"`
	HeapObjects       uint64 `json:"heapObjects,omitempty"`
	HeapInuseBytes    uint64 `json:"heapInuseBytes,omitempty"`
	HeapIdleBytes     uint64 `json:"heapIdleBytes,omitempty"`
	HeapReleasedBytes uint64 `json:"heapReleasedBytes,omitempty"`
	StackInuseBytes   uint64 `json:"stackInuseBytes,omitempty"`
	OtherSysBytes     uint64 `json:"otherSysBytes,omitempty"`
	SysBytes          uint64 `json:"sysBytes,omitempty"`
	GCCount           uint32 `json:"gcCount,omitempty"`
	RSSBytes          uint64 `json:"rssBytes"`
	PeakRSSBytes      uint64 `json:"peakRssBytes,omitempty"`
	TotalAllocBytes   uint64 `json:"totalAllocBytes"`
	Goroutines        int    `json:"goroutines"`
	SampledAt         string `json:"sampledAt"`
}
type ToolProgress struct {
	MediaState       string         `json:"mediaState,omitempty"`
	SourceSequence   int64          `json:"sourceSequence,omitempty"`
	Generated        *resources.Ref `json:"generated,omitempty"`
	Input            *ToolInput     `json:"input,omitempty"`
	OutputRef        *OutputRef     `json:"outputRef,omitempty"`
	Truncated        bool           `json:"truncated,omitempty"`
	CallID           string         `json:"callId"`
	Name             string         `json:"name"`
	Summary          string         `json:"summary"`
	ProviderExecuted bool           `json:"providerExecuted,omitempty"`
}

// ToolInput contains only displayable shell metadata, never raw tool arguments.
// Command is redacted before the worker emits it.
type ToolInput struct {
	Command        string `json:"command"`
	Directory      string `json:"directory"`
	TimeoutSeconds int    `json:"timeoutSeconds"`
}
type JobProgress struct {
	Change            string `json:"change,omitempty"`
	StartedAt         string `json:"startedAt,omitempty"`
	ExpiresAt         string `json:"expiresAt,omitempty"`
	WarnAt            string `json:"warnAt,omitempty"`
	WarnedAt          string `json:"warnedAt,omitempty"`
	DeadlineRevision  uint64 `json:"deadlineRevision,omitempty"`
	Signal            string `json:"signal,omitempty"`
	TerminationReason string `json:"terminationReason,omitempty"`
	CallID            string `json:"callId,omitempty"`
	TaskID            string `json:"taskId,omitempty"`
	ParentTaskID      string `json:"parentTaskId,omitempty"`
	ID                string `json:"id"`
	Directory         string `json:"directory"`
	Command           string `json:"command"`
	OutputPath        string `json:"outputPath"`
	Bytes             int64  `json:"bytes"`
	ExitCode          int    `json:"exitCode"`
	Complete          bool   `json:"complete"`
	Error             string `json:"error,omitempty"`
}
type Artifact struct {
	CallID       string `json:"callId,omitempty"`
	TaskID       string `json:"taskId,omitempty"`
	ParentTaskID string `json:"parentTaskId,omitempty"`
	ID           string `json:"id"`
	OutputPath   string `json:"outputPath"`
	Bytes        int64  `json:"bytes"`
	Complete     bool   `json:"complete"`
	Error        string `json:"error,omitempty"`
}

type OutputRef struct {
	ArtifactID string `json:"artifactId,omitempty"`
	OutputPath string `json:"outputPath,omitempty"`
	RunID      string `json:"runId,omitempty"`
	Turn       int32  `json:"turn,omitempty"`
	Bytes      int64  `json:"bytes"`
}

type AgentTask struct {
	ID            string     `json:"id"`
	ParentID      string     `json:"parentId,omitempty"`
	Join          string     `json:"join,omitempty"`
	Title         string     `json:"title"`
	Status        string     `json:"status"`
	Report        *OutputRef `json:"report,omitempty"`
	InterruptedBy string     `json:"interruptedBy,omitempty"`
}
