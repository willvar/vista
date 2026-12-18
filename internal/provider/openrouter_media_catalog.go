package provider

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"slices"
	"strings"
	"sync"
)

var (
	openRouterImageModelsURL = "https://openrouter.ai/api/v1/images/models"
	openRouterVideoModelsURL = "https://openrouter.ai/api/v1/videos/models"
)

const maxOpenRouterMediaCatalogBytes = 4 << 20

// fetchOpenRouterMediaCatalog refreshes OpenRouter's dedicated image and video
// model inventories (/api/v1/images/models and /api/v1/videos/models). Failures
// on either endpoint retain the existing rows of that kind so a transient
// OpenRouter outage cannot block or wipe the models.dev catalog.
func fetchOpenRouterMediaCatalog(ctx context.Context, client *http.Client, current map[string]map[string]OutputMetadata) (map[string]map[string]OutputMetadata, string) {
	endpoints := []struct {
		kind string
		url  string
	}{
		{kind: "image", url: openRouterImageModelsURL},
		{kind: "video", url: openRouterVideoModelsURL},
	}
	fetched := make(map[string]map[string]OutputMetadata, len(endpoints))
	var mu sync.Mutex
	var wg sync.WaitGroup
	for _, endpoint := range endpoints {
		if strings.TrimSpace(endpoint.url) == "" {
			continue
		}
		wg.Add(1)
		go func(kind, targetURL string) {
			defer wg.Done()
			attempt, cancel := context.WithTimeout(ctx, catalogDownloadTimeout)
			defer cancel()
			rows, err := downloadOpenRouterMediaModels(attempt, client, targetURL, kind)
			if err != nil {
				return
			}
			mu.Lock()
			fetched[kind] = rows
			mu.Unlock()
		}(endpoint.kind, endpoint.url)
	}
	wg.Wait()

	merged := map[string]map[string]OutputMetadata{}
	for providerID, rows := range current {
		if len(rows) > 0 {
			merged[providerID] = maps.Clone(rows)
		}
	}
	openrouter := map[string]OutputMetadata{}
	for id, row := range merged["openrouter"] {
		if _, replaced := fetched[outputKind(row)]; !replaced {
			openrouter[id] = row
		}
	}
	for _, kind := range []string{"image", "video"} {
		for id, row := range fetched[kind] {
			openrouter[id] = row
		}
	}
	if len(openrouter) > 0 {
		merged["openrouter"] = openrouter
	} else {
		delete(merged, "openrouter")
	}
	if len(merged) == 0 {
		return nil, ""
	}
	return merged, mediaCatalogRevision(merged)
}

func downloadOpenRouterMediaModels(ctx context.Context, client *http.Client, targetURL, kind string) (map[string]OutputMetadata, error) {
	data, err := fetchCatalogFile(ctx, client, targetURL, "OpenRouter "+kind, maxOpenRouterMediaCatalogBytes)
	if err != nil {
		return nil, err
	}
	return decodeOpenRouterMediaModels(data, kind)
}

func decodeOpenRouterMediaModels(data []byte, kind string) (map[string]OutputMetadata, error) {
	var payload struct {
		Data []struct {
			ID              string            `json:"id"`
			Name            string            `json:"name"`
			InputModalities []json.RawMessage `json:"input_modalities"`
		} `json:"data"`
	}
	if err := json.Unmarshal(data, &payload); err != nil {
		return nil, err
	}
	if payload.Data == nil {
		return nil, errors.New("OpenRouter media catalog missing data array")
	}
	rows := make(map[string]OutputMetadata, len(payload.Data))
	for _, item := range payload.Data {
		id := strings.TrimSpace(item.ID)
		if id == "" || len(id) > 512 {
			continue
		}
		name := strings.TrimSpace(item.Name)
		if name == "" || len(name) > 512 {
			name = id
		}
		inputs := parseOpenRouterMediaModalities(item.InputModalities)
		if len(inputs) == 0 {
			inputs = []string{"text"}
		}
		rows[id] = OutputMetadata{
			ID:     id,
			Name:   name,
			Kind:   kind,
			Input:  inputs,
			Output: []string{kind},
		}
	}
	return rows, nil
}

func parseOpenRouterMediaModalities(raw []json.RawMessage) []string {
	var result []string
	for _, entry := range raw {
		value := ""
		var plain string
		if err := json.Unmarshal(entry, &plain); err == nil {
			value = plain
		} else {
			var obj struct {
				Type string `json:"type"`
			}
			if err := json.Unmarshal(entry, &obj); err == nil {
				value = obj.Type
			}
		}
		value = strings.ToLower(strings.TrimSpace(value))
		switch value {
		case "text", "image", "audio", "video", "pdf":
			if !slices.Contains(result, value) {
				result = append(result, value)
			}
		}
	}
	return result
}

func mediaCatalogRevision(media map[string]map[string]OutputMetadata) string {
	if len(media) == 0 {
		return ""
	}
	data, err := json.Marshal(media)
	if err != nil {
		return ""
	}
	digest := sha256.Sum256(data)
	return hex.EncodeToString(digest[:])
}
