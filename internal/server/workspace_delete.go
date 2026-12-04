package server

import (
	"errors"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"vista/internal/platform"
)

const workspaceDeletePrefix = ".deleting-"

var workspaceDeleteOrigin http.CrossOriginProtection

func (p *workspaces) openWorkspaceRoot() (*os.Root, error) {
	path := filepath.Join(p.device.configDir, workspaceDataDirectory)
	before, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !before.IsDir() || !platform.PrivateMode(before.Mode()) {
		return nil, errors.New("workspaces directory must be private")
	}
	root, err := os.OpenRoot(path)
	if err != nil {
		return nil, err
	}
	after, err := root.Stat(".")
	if err != nil || !os.SameFile(before, after) {
		root.Close()
		return nil, errors.New("workspaces directory changed")
	}
	return root, nil
}

// A directory is staged before the registry is committed. After an interrupted
// delete, the registry decides whether to restore or purge the staged directory.
func (p *workspaces) recoverWorkspaceDeletes() {
	root, err := p.openWorkspaceRoot()
	if errors.Is(err, os.ErrNotExist) {
		return
	}
	if err == nil {
		defer root.Close()
		err = p.recoverWorkspaceDeleteDirectories(root)
	}
	if err != nil {
		log.Printf("recover workspace deletes: %v", err)
	}
}

func (p *workspaces) recoverWorkspaceDeleteDirectories(root *os.Root) error {
	entries, err := fs.ReadDir(root.FS(), ".")
	if err != nil {
		return err
	}
	var failures []error
	for _, entry := range entries {
		id, staged := strings.CutPrefix(entry.Name(), workspaceDeletePrefix)
		if !staged || !validWorkspaceID(id) || !entry.IsDir() {
			continue
		}
		if !slices.ContainsFunc(p.items, func(p workspaceEntry) bool { return p.ID == id }) {
			failures = append(failures, root.RemoveAll(entry.Name()))
		} else if _, err := root.Lstat(id); errors.Is(err, os.ErrNotExist) {
			failures = append(failures, root.Rename(entry.Name(), id))
		} else if err != nil {
			failures = append(failures, err)
		}
	}
	return errors.Join(failures...)
}

func workspaceDeleteError(w http.ResponseWriter, status int, code, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	jsonOut(w, map[string]string{"code": code, "message": message})
}

func (p *workspaces) deleteWorkspace(w http.ResponseWriter, r *http.Request, id string) {
	if err := workspaceDeleteOrigin.Check(r); err != nil {
		http.Error(w, "cross-origin delete is not allowed", http.StatusForbidden)
		return
	}
	var input struct {
		Confirm string `json:"confirm"`
	}
	if decodeSettingsRequest(http.MaxBytesReader(w, r.Body, 256), &input) != nil || input.Confirm != "delete-workspace" {
		http.Error(w, "explicit confirmation is required to delete this workspace", http.StatusBadRequest)
		return
	}
	if id == defaultWorkspace {
		workspaceDeleteError(w, http.StatusConflict, "default_workspace", "The default workspace cannot be deleted.")
		return
	}
	if !validWorkspaceID(id) {
		http.NotFound(w, r)
		return
	}
	p.op.Lock()
	defer p.op.Unlock()
	if p.device.ctx.Err() != nil {
		http.Error(w, "Vista is stopping", http.StatusServiceUnavailable)
		return
	}
	items := p.snapshot()
	index := slices.IndexFunc(items, func(entry workspaceEntry) bool { return entry.ID == id })
	if index < 0 {
		http.NotFound(w, r)
		return
	}

	var exists bool
	root, err := p.openWorkspaceRoot()
	if err == nil {
		defer root.Close()
		if info, statErr := root.Lstat(id); statErr == nil {
			if !info.IsDir() || !platform.PrivateMode(info.Mode()) {
				http.Error(w, "The workspace directory is not private", http.StatusConflict)
				return
			}
			exists = true
		} else if !errors.Is(statErr, os.ErrNotExist) {
			err = statErr
		}
		if _, statErr := root.Lstat(workspaceDeletePrefix + id); !errors.Is(statErr, os.ErrNotExist) {
			// An interrupted delete must be recovered before reusing the name.
			http.Error(w, "Workspace deletion recovery is required", http.StatusConflict)
			return
		}
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		http.Error(w, "Could not access the workspaces directory", http.StatusInternalServerError)
		return
	}
	if rt := p.apps[id]; rt != nil {
		if rt.app.ctx.Err() == nil {
			p.admission.Lock()
			counts, err := rt.app.store.SessionCounts(r.Context())
			if err != nil || counts.Running > 0 || counts.Jobs > 0 {
				p.admission.Unlock()
				if err != nil {
					http.Error(w, "Could not check whether work is running in the workspace", http.StatusInternalServerError)
				} else {
					workspaceDeleteError(w, http.StatusConflict, "workspace_busy", "Stop running work in this workspace before deleting it.")
				}
				return
			}
			// No newly admitted work may cross the decision to stop the runtime.
			rt.app.closeContext()
			p.admission.Unlock()
		}
		err := rt.closeAndDrain()
		if err == nil || rt.appClosed {
			p.detachRuntime(id, rt)
		}
		if err != nil {
			log.Printf("stop workspace for deletion: %v", err)
			http.Error(w, "Could not stop the workspace safely", http.StatusInternalServerError)
			return
		}
	}

	staged := workspaceDeletePrefix + id
	if exists {
		if err := root.Rename(id, staged); err != nil {
			http.Error(w, "Could not stage the workspace directory for deletion", http.StatusInternalServerError)
			return
		}
	}
	if err := p.saveRegistry(slices.Delete(items, index, index+1)); err != nil {
		if exists {
			if err := root.Rename(staged, id); err != nil {
				log.Printf("restore staged workspace directory: %v", err)
			}
		}
		http.Error(w, "Could not update the workspace registry", http.StatusInternalServerError)
		return
	}
	if exists {
		if err := root.RemoveAll(staged); err != nil {
			log.Printf("purge deleted workspace directory: %v", err)
			workspaceDeleteError(w, http.StatusInternalServerError, "workspace_cleanup_pending", "The workspace was removed. Vista will retry local data cleanup when it next starts.")
			return
		}
	}
	w.WriteHeader(http.StatusNoContent)
}
