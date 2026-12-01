package provider

import (
	"encoding/base64"
	"errors"
	"fmt"

	"net/http"
	"strings"
	modelcfg "vista/internal/model"
	"vista/internal/resources"
)

// Image is kept as bytes inside a running Worker. Callers must bound reads
// before constructing it; this layer also rejects oversized or mislabeled data.
type Image struct {
	MediaType string
	Data      []byte
}

const maxImageBytes = resources.MaxImageBytes

func validateImage(image Image) error {
	if len(image.Data) == 0 || len(image.Data) > maxImageBytes {
		return errors.New("image must be 1 byte to 50 MiB")
	}
	if image.MediaType != "image/png" && image.MediaType != "image/jpeg" && image.MediaType != "image/webp" && image.MediaType != "image/gif" {
		return errors.New("unsupported image media type")
	}
	if detected := http.DetectContentType(image.Data); detected != image.MediaType {
		return errors.New("image media type does not match content")
	}
	return nil
}

func imageDataURL(image Image) (string, error) {
	if err := validateImage(image); err != nil {
		return "", err
	}
	return "data:" + image.MediaType + ";base64," + base64.StdEncoding.EncodeToString(image.Data), nil
}

func imagePayloads(message ChatMessage) ([]string, error) {
	if len(message.Images) == 0 {
		return nil, nil
	}
	if message.Role != "user" {
		return nil, errors.New("images require a user message")
	}
	result := make([]string, 0, len(message.Images))
	for _, image := range message.Images {
		encoded, err := imageDataURL(image)
		if err != nil {
			return nil, err
		}
		result = append(result, encoded)
	}
	return result, nil
}

func validateImageMessages(messages []ChatMessage) error {
	for _, message := range messages {
		if len(message.Images) == 0 {
			continue
		}
		if message.Role != "user" {
			return errors.New("images require a user message")
		}
		for _, image := range message.Images {
			if err := validateImage(image); err != nil {
				return err
			}
		}
	}
	return nil
}

func imageBase64(dataURL string) string {
	return strings.SplitN(dataURL, ",", 2)[1]
}

// The canonical history retains a tool result and its call ID. Protocols in
// this adapter set accept images as user input, so only the outgoing request
// gets an explicitly identified runtime attachment after the text tool result.
// This never creates a user message in the conversation or checkpoint.
func projectToolImages(messages []ChatMessage) []ChatMessage {
	var result []ChatMessage
	var images, media []Image
	var calls []string
	flush := func() {
		if len(images)+len(media) != 0 {
			result = append(result, ChatMessage{Role: "user", Content: "Runtime attachments from tool calls " + strings.Join(calls, ", ") + ". These are tool results, not a new user request.", Images: images, InlineMedia: media})
			images, media, calls = nil, nil, nil
		}
	}
	for _, message := range messages {
		if message.RuntimeData && message.Role == "system" && len(message.Images) != 0 {
			flush()
			attachments := message.Images
			message.Images = nil
			result = append(result, message, ChatMessage{Role: "user", RuntimeData: true, Content: "Runtime attachments from the preceding completion event. These are tool results, not a new user request.", Images: attachments})
			continue
		}
		if message.Role != "tool" {
			flush()
		} else if len(message.Images)+len(message.InlineMedia) != 0 {
			images = append(images, message.Images...)
			media = append(media, message.InlineMedia...)
			calls = append(calls, message.ToolCallID)
			message.Images, message.InlineMedia = nil, nil
		}
		result = append(result, message)
	}
	flush()
	return result
}

// MaxInlineResourceBytes leaves headroom for base64 and the rest of a Gemini
// request. Other adapters can provide their own limits when they add support.
const MaxInlineResourceBytes = 14 << 20

func ResourceModality(mediaType string) string {
	switch mediaType {
	case "application/pdf":
		return "pdf"
	case "audio/aac", "audio/flac", "audio/mp4", "audio/mpeg", "audio/ogg", "audio/wav", "audio/wave", "audio/webm", "application/ogg":
		return "audio"
	case "video/mp4", "video/webm":
		return "video"
	default:
		if resources.ValidImageType(mediaType) {
			return "image"
		}
		return ""
	}
}

func DetectResourceMedia(data []byte) string { return resources.DetectMediaType(data) }

func ValidateResourceInput(model modelcfg.Model, media Image) error {
	modality := ResourceModality(media.MediaType)
	if modality == "" {
		return fmt.Errorf("original format %q has no supported model input representation; use a file tool instead", media.MediaType)
	}
	if err := ResourceInputError(model, modality); err != nil {
		return err
	}
	if modality == "image" {
		return validateImage(media)
	}
	if len(media.Data) == 0 || len(media.Data) > MaxInlineResourceBytes {
		return errors.New("non-image inline input must be 1 byte to 14 MiB")
	}
	if DetectResourceMedia(media.Data) != media.MediaType {
		return errors.New("resource media type does not match content")
	}
	return nil
}

func validateInlineInputs(model modelcfg.Model, media []Image) error {
	total := 0
	for _, item := range media {
		if ResourceModality(item.MediaType) == "image" {
			return errors.New("images must use the image input channel")
		}
		if err := ValidateResourceInput(model, item); err != nil {
			return err
		}
		total += len(item.Data)
		if total > MaxInlineResourceBytes {
			return errors.New("combined non-image inline input exceeds 14 MiB")
		}
	}
	return nil
}
