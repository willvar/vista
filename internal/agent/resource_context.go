package agent

import (
	"context"
	"fmt"
	"slices"
	"strings"

	"vista/internal/instance"
	"vista/internal/provider"
	"vista/internal/resources"
	"vista/internal/workerproto"
)

// Only this per-request copy contains image bytes. Canonical context and its
// checkpoints retain hashes even when the selected model cannot accept images.
func materializeResources(ctx context.Context, command workerproto.Command, messages []provider.ChatMessage) ([]provider.ChatMessage, error) {
	result := append([]provider.ChatMessage(nil), messages...)
	var library resources.Library
	var unlock func()
	defer func() {
		if unlock != nil {
			unlock()
		}
	}()
	accepts := provider.SupportsImageInput(command.Model.Provider) && (command.Model.ImageInput == nil || *command.Model.ImageInput)
	for i, m := range result {
		if len(m.Resources) == 0 {
			// An interjection can switch the model after the tool read. Never
			// silently send the original using an incompatible adapter.
			if len(m.Images)+len(m.InlineMedia) > 0 {
				for _, media := range append(append([]provider.Image(nil), m.Images...), m.InlineMedia...) {
					if err := provider.ResourceInputError(command.Model, provider.ResourceModality(media.MediaType)); err != nil {
						m.Images, m.InlineMedia = nil, nil
						m.Content += "\n[Original unavailable on this request: " + err.Error() + "]"
						break
					}
				}
				result[i] = m
			}
			continue
		}
		m.Images = nil
		m.Content += m.ResourceText()
		for _, ref := range m.Resources {
			if ref.ReferenceOnly || !m.VisualInput() || !accepts {
				continue
			}
			if !strings.HasPrefix(ref.MediaType, "image/") {
				continue
			}
			if ref.Bytes > resources.MaxImageBytes {
				return nil, fmt.Errorf("resource %s exceeds the supported image input size", ref.Hash)
			}
			if unlock == nil {
				dir, err := instance.DirFor(ctx)
				if err != nil {
					return nil, err
				}
				library = resources.Library{StateDir: dir}
				unlock, err = library.Lock(ctx)
				if err != nil {
					return nil, err
				}
			}
			data, err := library.ReadContext(ctx, ref)
			if err != nil {
				return nil, fmt.Errorf("read image resource %s: %w", ref.Hash, err)
			}
			m.Images = append(m.Images, provider.Image{MediaType: ref.MediaType, Data: data})
		}
		if !accepts && slices.ContainsFunc(m.Resources, func(ref resources.Ref) bool { return !ref.ReferenceOnly }) {
			m.Content += "\n[Visual content is retained but omitted from this request because the current model does not support image input.]"
		}
		result[i] = m
	}
	return result, nil
}
