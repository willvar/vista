package store

import (
	"context"
	"encoding/json"
	"maps"
	"slices"

	"gorm.io/gorm"
)

// ClearModelSelections clears saved choices, not a session's last run model,
// queued inputs or execution history. Use the existing selection revision so
// live and reconnecting clients both accept the reset over stale snapshots.
func (s *Store) ClearModelSelections(ctx context.Context, keys, connections map[string]bool) ([]string, error) {
	if len(keys) == 0 {
		return nil, nil
	}
	modelKeys, err := json.Marshal(slices.Collect(maps.Keys(keys)))
	if err != nil {
		return nil, err
	}
	connectionRefs, err := json.Marshal(slices.Collect(maps.Keys(connections)))
	if err != nil {
		return nil, err
	}
	var sessions []string
	err = s.orm.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if err := tx.Raw(`WITH removed(key) AS (SELECT value FROM json_each(?)), connections(ref) AS (SELECT value FROM json_each(?)),
			clearing_override(id) AS MATERIALIZED (
				SELECT id FROM sessions WHERE model_override_connection IN connections OR (model_override_connection = '' AND model_override_key IN removed)
			)
			UPDATE sessions SET
				model_override_key = CASE WHEN id IN clearing_override THEN '' ELSE model_override_key END,
				model_override_connection = CASE WHEN id IN clearing_override THEN '' ELSE model_override_connection END,
				manual_model_key = '', manual_model_connection = '', manual_reasoning_effort = '', processing_tier = '',
				model_override_revision = model_override_revision + 1
			WHERE id IN clearing_override OR manual_model_connection IN connections
				OR (manual_model_connection = '' AND manual_model_key IN removed)
				OR (model_override_revision = 0 AND model_override_key = '' AND manual_model_key = '' AND model_key IN removed)
			RETURNING id`, string(modelKeys), string(connectionRefs)).Scan(&sessions).Error; err != nil {
			return err
		}
		return tx.Model(&preferenceRow{}).Where("manual_model_key IN (SELECT value FROM json_each(?))", string(modelKeys)).Update("manual_model_key", "").Error
	})
	return sessions, err
}
