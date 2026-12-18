package provider

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"time"

	"golang.org/x/sync/errgroup"
)

type ModelCatalogInfo struct {
	Revision      string `json:"revision"`
	MediaRevision string `json:"mediaRevision,omitempty"`
	ModelCount    int    `json:"modelCount"`
	ProviderCount int    `json:"providerCount"`
	UpdatedAt     string `json:"updatedAt,omitempty"`
}

func (catalog *ModelCatalogSnapshot) Info() ModelCatalogInfo {
	if catalog == nil {
		return ModelCatalogInfo{}
	}
	info := ModelCatalogInfo{
		Revision:      catalog.data.Revision,
		MediaRevision: catalog.data.MediaRevision,
		ProviderCount: len(catalog.models),
		UpdatedAt:     catalog.data.UpdatedAt,
	}
	for _, models := range catalog.models {
		info.ModelCount += len(models)
	}
	return info
}

// FetchModelCatalog stages the models.dev catalog and supplementary public
// media inventories without changing the active directory. OpenRouter media
// endpoints are best-effort: a transient failure retains the previously cached
// media rows instead of failing the models.dev update.
func FetchModelCatalog(ctx context.Context, client *http.Client) (*ModelCatalogSnapshot, error) {
	current := CurrentModelCatalog()
	group, fetchCtx := errgroup.WithContext(ctx)
	var modelsDev *modelsDevCatalog
	var media map[string]map[string]OutputMetadata
	var mediaRevision string
	group.Go(func() (err error) {
		modelsDev, err = fetchModelsDevCatalog(fetchCtx, client)
		return err
	})
	group.Go(func() error {
		media, mediaRevision = fetchOpenRouterMediaCatalog(fetchCtx, client, current.data.Media)
		return nil
	})
	if err := group.Wait(); err != nil {
		return nil, err
	}
	updatedAt := current.data.UpdatedAt
	if updatedAt == "" || modelsDev.Revision != current.data.Revision || mediaRevision != current.data.MediaRevision {
		updatedAt = time.Now().UTC().Format(time.RFC3339)
	}
	file := modelCatalogFileFromModelsDev(modelsDev, updatedAt, media, mediaRevision)
	data, err := json.Marshal(file)
	if err != nil {
		return nil, err
	}
	return decodeModelCatalog(data)
}

func ModelCatalogPath(dir string) string { return filepath.Join(dir, "model-catalog.json") }

func legacyOMPCatalogPath(dir string) string { return filepath.Join(dir, "omp-models.json") }

// HasModelCatalogFile reports whether dir contains either the current catalog
// snapshot or a legacy pre-migration cache file.
func HasModelCatalogFile(dir string) bool {
	if _, err := os.Stat(ModelCatalogPath(dir)); err == nil {
		return true
	}
	_, err := os.Stat(legacyOMPCatalogPath(dir))
	return err == nil
}

// Save replaces the last good on-disk snapshot only after a complete write.
// Activation is separate so the server can validate connections before saving.
func (catalog *ModelCatalogSnapshot) Save(dir string) error {
	data, err := json.Marshal(catalog.data)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	file, err := os.CreateTemp(dir, ".model-catalog-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	defer file.Close()
	if _, err := file.Write(data); err != nil {
		return err
	}
	if err := file.Sync(); err != nil {
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	return os.Rename(file.Name(), ModelCatalogPath(dir))
}

var catalogDiskState struct {
	sync.Mutex
	path    string
	version ModelCatalogInfo
	modTime time.Time
	size    int64
}

// LoadModelCatalog is used at server startup and at Worker execution boundaries.
// A stat avoids reparsing an unchanged catalog for every user message. If
// model-catalog.json does not exist yet, it falls back to migrating the
// models.dev section from a legacy omp-models.json file.
func LoadModelCatalog(dir string) error {
	catalogDiskState.Lock()
	defer catalogDiskState.Unlock()
	path := ModelCatalogPath(dir)
	legacy := false
	info, err := os.Stat(path)
	if errors.Is(err, os.ErrNotExist) {
		legacyPath := legacyOMPCatalogPath(dir)
		info, err = os.Stat(legacyPath)
		if errors.Is(err, os.ErrNotExist) {
			emptyModelCatalog.Activate()
			return nil
		}
		path = legacyPath
		legacy = true
	}
	if err != nil {
		return err
	}
	if current := CurrentModelCatalog().Info(); current.Revision != "" &&
		catalogDiskState.path == path && catalogDiskState.version == current &&
		catalogDiskState.modTime.Equal(info.ModTime()) && catalogDiskState.size == info.Size() {
		return nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	snapshot, err := decodeModelCatalog(data)
	if err != nil {
		if legacy && errors.Is(err, errLegacyCatalogMissingModelsDev) {
			emptyModelCatalog.Activate()
			return nil
		}
		return err
	}
	snapshot.Activate()
	catalogDiskState.path, catalogDiskState.version = path, snapshot.Info()
	catalogDiskState.modTime, catalogDiskState.size = info.ModTime(), info.Size()
	return nil
}
