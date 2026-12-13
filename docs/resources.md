# Session resources

[简体中文](./resources.zh-CN.md)

Vista stores immutable originals in local storage or an encrypted object-storage backend.
Identical bytes share one active original across sessions; retained copies at other destinations count separately.
Ordinary file uploads and `publish_resource` are not subject to the 50 MiB image-input limit.
Images sent directly to a model still have a 50 MiB limit each. Previewing and processing an original may have lower limits than storing it.
`read_resource` can read a local path for a compatible request without publishing the original.
This library is separate from project working directories and output/process logs.

Generated image and video originals reuse the same backends, SHA-256 IDs and Session ownership. Generated MP4/WebM originals are limited to 128 MiB and remain available by resource ID after the upstream URL expires. The original video is retained as a result; direct input requires a compatible model and adapter. The tool reports success only after the Session owns the original. Decisions retain their structured result as a tool artifact, not a media resource. `list_resources` lists generated media and files delivered through `publish_resource`, not user inputs. `stage_resource` makes an owned original available as a local path for other tools without publishing an output. `read_resource` accepts inputs and outputs; Gemini adapters can also inline PDF, audio, or video when declared by the model.

## Storage location

Click **+** in the Storage header and select a supported storage type. DOFS is currently the only configurable type. It takes an S3-compatible HTTP(S) endpoint, bucket, optional region and prefix, and access credentials.
Saving or testing a configuration does not switch storage. The **Storage location** list always includes local storage and lists saved configurations by name and type. The **In use** badge marks the active location, not an unsaved selection. Select a location and choose **Save changes** to start migration; the badge moves only when verification finishes.
Changing the active location's endpoint, bucket or prefix requires another configuration and an explicit switch. Renaming or updating its credentials does not migrate any files.
The location applies to all conversations in the Profile, not a browser or an individual conversation.
Local directories are not selectable; databases, settings, locks, process logs and project files do not move.
The byte-storage layer is independent of resource origin and media policy; changing storage does not enable additional model input/output modalities.

Object storage uses the independent [DOFS](https://github.com/willvar/dofs) Go backend without FUSE or a PostgreSQL requirement.
Each registered backend has an instance-managed namespace and local DOFS SQLite metadata under `state/resource-backends/`.
Objects are encrypted with DOFS chunked AES-GCM; this is server-managed encryption, not zero-knowledge storage.
Access credentials and the generated master key use the `storage` section's private `key.json` bundles and are never returned to settings forms or shared state.
Blank access fields reuse credentials for the same saved location. Tests do not save the form or replace live credentials; saving replacement connection settings first verifies them.
The active and any protected migration target cannot be removed. Removing an inactive name does not delete any files; physical identities, keys and recovery records needed to account for old copies stay private.
An older active or last selected DOFS location appears as a saved configuration without changing its backend identity or encryption key. Unused configurations with no interrupted test to recover are not queried for resource usage.
Storage requests use the existing Global requests network policy and preserve SDK request contexts, retries and connection cleanup.

Originals are staged with bounded buffers in private `state/resource-staging/` files when hashing, transferring or serving seekable remote downloads.
Temporary copies still need local disk capacity; normal completion and startup recovery remove them.
Recovering object-backed resources requires the Vista database, matching DOFS metadata and encryption keys as well as encrypted objects.
Back up these local files consistently; object storage alone is not a conversation backup.
Full reset removes local metadata and keys, not remote objects. Plan any backup or remote cleanup before resetting.

## Capacity and reservations

Use **Settings → Storage → Change limit** for the current destination. Enter the limit in MiB (1 MiB = 1,048,576 bytes).
**No limit** means Vista does not cap the stored originals. Actual space is still limited by available disk space or by the storage service and local staging space. The page shows remaining quota only when there is a limit.
The first local limit preallocates a reusable data file in `state/resource-pool/` and transfers existing originals into it after verification. This needs room for the new pool alongside the old originals. You can resize the pool but cannot remove the local limit in settings.
Without a local limit, Vista reads and writes the existing `state/resources/` layout without preallocating a pool.
The limit covers original bytes, not the total space used by Vista. Indexes, temporary files, databases and the emergency reserve require additional space.
The local safe-close target is 16 MiB plus 8 MiB per configured concurrent execution. A physical disk-full error can release this reserve for checkpointing and cleanup. New uploads may have to wait for space to replenish it.
These files are not an exclusive disk volume. Other applications, snapshots and copy-on-write can still prevent writes.

For DOFS, enter `0` to remove Vista's limit.
Remaining quota subtracts retained and reserved bytes from the limit. Cleanup returns space to the pool; reducing the pool size returns space to the filesystem. Removing a reference alone does neither.
Capacity cannot be reduced below used plus reserved bytes. A live upload occupying the part to be removed must finish or be cancelled first.

## Long messages

If the assembled message, including quotes and path references, exceeds 64 KiB of UTF-8, the composer shows a notice and Vista sends the complete text as `message.txt` without an extra confirmation.
The service marks the reference with `messageText: true`. A file uploaded under the same name is still an ordinary attachment, not an instruction.
The model receives a preview and instructions to read the original using `read_file` with its hash and `byteOffset: 0`, then follow `nextOffset`. A particular model may not follow those instructions.
The editor and withdrawal actions retrieve the full text on demand. The JSON request limit is 32 MiB including escaping and metadata; attach larger documents explicitly with a short request.

## References and retention

SQLite stores `resources` metadata, `session_resources` ownership, and ordered
`message_resources` / `queued_input_resources` links. Original filenames belong
to references, so sharing bytes does not overwrite another Session's filename.
No attachment binary is stored in SQLite, Worker commands or context checkpoints.

The Session is the retention root. Closing a Session, withdrawing/discarding queued
input, compaction, cancellation, failure, and restart retain its ownership. Deleting
the Session cascades its links; another Session's links keep shared originals alive.
Conversation rollback also releases ownership held only by discarded history; those resources are no longer exposed by that conversation. Originals with no references remain in storage until explicit cleanup in Settings → Storage.
Earlier tool imports/rereads retain their ownership through later rollbacks; replacement messages retain only their explicitly submitted, already-owned image references.
Vista does not automatically delete unreferenced originals. There is no action to strip attachments while retaining chat text.

The current WebUI sends references to uploaded attachments, not their original bytes as model input. API clients that explicitly submit direct-input image references can still activate them for a compatible model. Later requests keep the references; changing models does not resend old attachments.

`read_resource` takes exactly one of `path` (an accessible absolute local file path) or `hash` (an exact hash owned by the conversation). A path read uses the file’s current bytes only for the next compatible model request and returns no retained resource hash or browser URL. A hash read uses the stored original without changing its ownership. To deliver a local file as an output, use `publish_resource`.

`publish_resource` and `list_resources` return ownership-checked browser URLs for retained outputs. Hash-based `read_resource` can return this URL for an already owned original. Use the returned URL in `![description](url)`; local paths and `file:` URLs cannot display an image in the browser. `list_resources` pages outputs by hash, not user attachments or temporary reads.
Runtime image input is projected
after the complete tool-result group, without persisting an artificial user message.
The one-request activation is not serialized into history or checkpoints. Live
context-overflow recovery preserves pending attachments until the request succeeds;
it does not reactivate historical images.
Delegated tasks can use the Session's resource tools, but do not automatically
inherit the parent's current image payload.

## Disk operations and API

Local publication verifies the SHA-256 identity and logical size. A configured pool writes into free ranges of an existing data file; its checksummed index selects the published ranges. Readers never receive the entire data file. A failed reference transaction can leave a cleanable orphan, not a committed reference to a partial upload.

`GET /api/resource-storage` includes `capacity` for the current destination. `POST` to the same endpoint with `{"action":"capacity","revision":"…","capacityBytes":N}` applies a capacity change using the current configuration revision. Use a positive amount for local storage.
`state/resource-quota.sqlite` holds accounting and upload reservations. Include it, the pool index and data, and `state/resource-transfers/` when backing up a quiescent profile. The storage view receives revisions over shared SSE.

For resumable uploads, use SDK `uploadFile` and `cancelUpload`, or these routes with base `/api/drafts/{key}/uploads` or `/api/sessions/{id}/uploads`:

1. `POST` `{name, bytes, sha256?}` (add `revision` for drafts) before sending file bytes. The receipt contains the transfer `id`, `bytes`, `chunkBytes` and confirmed `offset`. A reservation is scoped to the destination and its storage epoch.
2. `PATCH /{id}?offset=N` with up to 1 MiB of raw bytes. Only use the next acknowledged offset. A pooled local transfer writes directly into assigned ranges; DOFS uses a private local staging file.
3. `GET /{id}` resumes from the durable offset. The browser may ask you to reselect the original file after a reload and checks its digest. `DELETE /{id}` cancels the transfer. Unfinished transfers expire after 24 hours without a manifest update.
4. `POST /{id}/complete` verifies the contents and commits ownership, returning the saved draft or session reference. A stale revision or offset can return 409, an expired upload 404, insufficient capacity 507, and temporary admission failure 503. Never resume a different file under the same ID.

- `POST /api/sessions/:id/resources?name=<filename>` remains available for raw uploads to an open conversation with a ready Worker. Without `attachment=1` it requires a supported image type and at most 50 MiB. `attachment=1` stores an ordinary reference. Supply `Content-Length` to reserve the entire file up front. For unknown lengths Vista charges each buffered frame before staging it. Raw uploads may need a complete staging copy in `state/inputs/`; use the resumable API for large files.
- Message submissions include these references in `images`; Base64 image bodies are not accepted by the message API.

- `GET /api/resource-storage` returns the current asynchronous operation and last
  scan. `POST` with `{"action":"scan"}` or `{"action":"clean"}` returns 202 and
  starts one operation; concurrent requests share the running operation.
- Usage counts each published original at the current location once. Temporary data and redundant copies do not appear as files available to clean.
  Cleanup rechecks ownership immediately before each deletion, reports count and
  freed bytes, and finishes with a fresh scan. Closing the settings modal does not
  cancel the server operation. Page requests abort when the component unmounts.
- `GET /api/sessions/:id/resources/:hash` serves the original only if that Session
  owns it. Existing message image URLs continue to resolve ordered attachments.
  `?metadata=1` reads the owned reference without opening the original; the viewer
  uses its media type and loads bytes only when opened.

## Migration and reclamation

A storage change is one durable background task; closing settings does not cancel it.
The source remains the only active backend throughout copying, including originals published by running conversations.
Copies are identified by plaintext SHA-256 and size, uploaded as immutable objects and verified by reading the destination back.
Publication notifications coalesce wakeups, but notifications and an empty work queue never prove completeness.

The final check takes the cross-process publication lock and re-enumerates source originals plus retained logical references.
The destination's durable verified inventory must cover both sets before one Vista SQLite transaction commits its active backend, incremented storage epoch and completed migration state.
No remote transfer, HEAD request or content hashing runs in that final critical section.
Workers resolve the active backend after taking the lock; private publication frames carry its ID and epoch, and ownership commits conditionally validate that epoch.
Published RPC/tool results retain lock protection until ownership acknowledgement or Worker shutdown even if their caller cancels.
The ordinary resource lock still serializes operations and may wait for uploads/downloads; this is not a constant-time or zero-wait switch.

A failed transfer keeps the source active and can retry; interrupted single files restart as fresh immutable uploads without discarding uncertain-object recovery keys.
Cancellation before cutover stops copying and leaves the source active; returning after cutover is a new reverse migration.
Uncancelled work is recovered after restart and target proofs are reverified.
Continuous creation faster than synchronization can delay completion; Vista does not force conversations to stop or switch with a missing original.

**Clean unreferenced resources** requires confirmation and only deletes originals at the current location that no session, queued input, message or draft needs. Closing a conversation does not remove these references.
The service rechecks ownership, the active storage revision and operation locks before deletion. A durable fence rejects late ownership commits without keeping a database transaction open over network I/O.

Vista separately reclaims abandoned temporary files, incomplete uploads and redundant migration copies without requiring the storage view to be open.
Maintenance runs at startup, after migration completion or cancellation, and on the hourly transfer sweep. Failed checks and interrupted object publication can also trigger maintenance.
Uploads with valid resumable state keep their confirmed bytes and reservations. A failed migration remains protected until retried or cancelled.
Before removing a retired source or a cancelled target copy, Vista checks the migration record and verifies the active original's length and SHA-256. If it cannot verify the surviving copy, it keeps the other copy and retries later.

Upload intents precede payload transfer; exact-namespace inventories also find uncertain PUTs which appear after interruption.
Multipart cleanup uses the SDK’s list and abort APIs with the managed object keys. It never falls back to a bucket-wide scan or deletes another namespace. If the provider cannot confirm the result, Vista retains recovery state.
Successful deletion is confirmed before recovery records and accounting are retired; failures remain retryable.
Unreachable storage is reported as unverifiable rather than empty.
The quota ledger can include pending objects until removal is confirmed. It is not a provider billing report and does not track encryption overhead or historical versions.
Object-storage verification requires a bucket with versioning disabled; Vista does not change bucket policies.

`GET /api/resource-storage` returns redacted `config.presets`, `activePresetId`, `targetPresetId` for a protected migration, the private-section revision and current migration state.
`POST` supports `check` and `save` with `{config, revision, presetId?}`. The form includes `name` and the DOFS connection fields.
`remove` and `migrate` require `{presetId, revision}`. To migrate back to local storage, explicitly send `presetId: ""`; omitting the destination does not select it.
An empty `activePresetId` or `targetPresetId` denotes local storage; an absent `targetPresetId` means no protected migration target. The active ID is unchanged until verified cutover, and selecting the current target is a no-op.
`cancel`/`retry` use `{migrationId}`. Check and activation preflight perform encrypted read/write/delete verification; a failure returns a request-local `checkError` with the latest revision and does not start a migration.
`scan` and `clean` retain their asynchronous 202 contract.
Progress and final state reuse scoped storage SSE snapshots, not browser polling.

## Verification

`internal/resources/library_test.go`, `internal/store/resource_storage_test.go`,
`internal/agent/resource_context_test.go`, `internal/provider/media_test.go`,
`internal/server/resource_storage_test.go`, and `internal/server/resource_upload_test.go` exercise original integrity, independent
ownership/names, close/restart/delete behavior, failed commits, concurrent cleanup,
model switching, checkpoint references, tool rereading and protocol projection.
Frontend tests cover delayed withdrawal reads across Session switches;
`web/e2e/resource-storage.spec.ts` and `images.spec.ts` cover the UI and persistence
using an isolated server, synthetic Provider and Chrome profile.

`internal/resources/migration_test.go`, `internal/configstore/storage_test.go`, `internal/server/resource_storage_config_test.go` and `internal/worker/resource_ack_linux_test.go` cover migration races, transaction boundaries, credentials, retry, recovery and acknowledgement protection.
`web/e2e/resource-destination.spec.ts` covers native-application settings, ongoing publication, cancellation/retry, reverse migration, cleanup, conflicts and responsive controls using the shared bounded HTTP fixture.
That fixture does not validate S3 signatures.
Run the real service contract separately:

```sh
VISTA_TEST_S3_BINARY=/path/to/minio GOWORK=off go test ./internal/resources -run '^TestResourceStorageLiveS3$' -count=1 -timeout=150s
```

Alternatively provide `VISTA_TEST_S3_ENDPOINT`, `VISTA_TEST_S3_BUCKET`, `VISTA_TEST_S3_ACCESS_KEY`, `VISTA_TEST_S3_SECRET_KEY`, and optional `REGION`/`PREFIX`/`SESSION_TOKEN` variables with the same `VISTA_TEST_S3_` prefix.
The test writes only a newly generated child prefix and namespace, installs cleanup before its first payload, and does not change bucket-wide policies.
A fixture pass does not establish live compatibility with every provider endpoint.
