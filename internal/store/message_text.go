package store

import (
	"context"
	"errors"
	"unicode/utf8"

	"vista/internal/resources"
	"vista/internal/workerproto"
)

// Only server-derived text can carry user-request provenance. Publish the
// immutable original before starting SQL and keep the library lock until the
// caller commits the reference and its event, just like uploaded images.
func (s *Store) prepareMessage(ctx context.Context, content string, images []Image) (string, []Image, func(), error) {
	if !utf8.ValidString(content) {
		return "", nil, nil, errors.New("invalid UTF-8 message")
	}
	for _, image := range images {
		if image.MessageText {
			return "", nil, nil, errors.New("send message text as content, not as an attachment")
		}
	}
	if err := ValidateImages(images); err != nil {
		return "", nil, nil, err
	}
	if len(content) > workerproto.MaxInlineUserBytes {
		images = append(images[:len(images):len(images)], Image{ReferenceOnly: true, MessageText: true, Name: "message.txt", MediaType: "text/plain", Data: []byte(content)})
		content = workerproto.TextPreview(content, 512)
	}
	unlock, err := s.lockImages(ctx, images)
	if err != nil {
		return "", nil, nil, err
	}
	images, err = s.prepareImages(ctx, images)
	if err != nil {
		unlock()
		return "", nil, nil, err
	}
	return content, images, unlock, nil
}

// Edit and withdrawal are explicit reads. Never send the display preview back
// as editable text or expose the synthetic reference as another attachment.
func (s *Store) editableText(ctx context.Context, content string, refs []resources.Ref) (string, []resources.Ref, error) {
	for i, ref := range refs {
		if !ref.MessageText {
			continue
		}
		unlock, err := s.library.Lock(ctx)
		if err != nil {
			return "", nil, err
		}
		defer unlock()
		data, err := s.library.ReadContext(ctx, ref)
		if err != nil {
			return "", nil, err
		}
		return string(data), append(refs[:i], refs[i+1:]...), nil
	}
	return content, refs, nil
}
