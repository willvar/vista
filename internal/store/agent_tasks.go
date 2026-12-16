package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"

	"vista/internal/workerproto"

	"gorm.io/gorm"
)

// After foreground finalization only a registered, live background task may
// keep writing to the original trace. A sibling or late root event cannot.
func executionActive(ctx context.Context, tx *gorm.DB, sessionID, runID, taskID string) (bool, error) {
	var active bool
	err := tx.WithContext(ctx).Raw(`SELECT EXISTS(SELECT 1 FROM runs WHERE id=? AND session_id=? AND status='running')
 OR EXISTS(SELECT 1 FROM agent_tasks WHERE run_id=? AND session_id=? AND task_id=? AND background=1 AND status='started')`, runID, sessionID, runID, sessionID, taskID).Row().Scan(&active)
	return active, err
}

func (s *Store) RecordAgentTask(ctx context.Context, sessionID string, result workerproto.Result) (*Event, error) {
	task := result.Task
	if task == nil || result.RunID == "" || task.ID == "" || task.ID != result.TaskID || task.ParentID != result.ParentTaskID ||
		(task.Status != "started" && task.Status != "succeeded" && task.Status != "failed" && task.Status != "canceled" && task.Status != "interrupted") {
		return nil, errors.New("invalid agent task")
	}
	result.AckID = ""
	data, err := json.Marshal(result)
	if err != nil {
		return nil, err
	}
	tx, err := s.begin(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var changed sql.Result
	if task.Status == "started" {
		active, err := executionActive(ctx, tx, sessionID, result.RunID, task.ParentID)
		if err != nil || !active {
			return nil, err
		}
		changed, err = execSQL(ctx, tx, `INSERT OR IGNORE INTO agent_tasks(session_id,run_id,task_id,parent_task_id,join_policy,status,background,data)
 VALUES(?,?,?,?,?,'started',? OR EXISTS(SELECT 1 FROM agent_tasks WHERE run_id=? AND task_id=? AND background=1),?)`, sessionID, result.RunID, task.ID, task.ParentID, task.Join, task.Join == "detached", result.RunID, task.ParentID, data)
		if err != nil {
			return nil, err
		}
	} else {
		changed, err = execSQL(ctx, tx, `UPDATE agent_tasks SET status=?,data=? WHERE session_id=? AND run_id=? AND task_id=? AND status='started'`, task.Status, data, sessionID, result.RunID, task.ID)
		if err != nil {
			return nil, err
		}
	}
	n, err := changed.RowsAffected()
	if err != nil || n == 0 {
		return nil, err
	}
	// The foreground gate must still see unmatched main-agent tool starts.
	// Detached tasks have no later run finish, so settle their own tools here.
	if task.Status != "started" && task.ParentID != "" {
		unknown, err := appendUnknownTools(ctx, tx, sessionID, result.RunID, task.ID)
		if err != nil {
			return nil, err
		}
		if unknown > 0 && task.Status == "succeeded" {
			return nil, errors.New("task ended without confirmed tool results")
		}
	}
	event, err := appendEvent(ctx, tx, sessionID, "agent_task", result)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit().Error; err != nil {
		return nil, err
	}
	return &event, nil
}

func (s *Store) ActiveAgentTask(ctx context.Context, sessionID, runID, taskID string) (bool, error) {
	var active bool
	err := s.orm.WithContext(ctx).Raw(`SELECT EXISTS(SELECT 1 FROM agent_tasks WHERE session_id=? AND run_id=? AND task_id=? AND status='started' AND parent_task_id!='')`, sessionID, runID, taskID).Row().Scan(&active)
	return active, err
}

// RestartDelegations reads terminal ordinary delegations of the interrupted
// run. A successful notice delivered to main was committed to model history
// in the same transaction, so it need not be handed to the model again.
func (s *Store) RestartDelegations(ctx context.Context, sessionID, runID string, limit int) ([]workerproto.AgentTask, error) {
	rows, err := s.orm.WithContext(ctx).Raw(`SELECT t.data FROM agent_tasks t
 WHERE t.session_id=? AND t.run_id=? AND t.parent_task_id!='' AND t.background=0 AND t.status!='started'
 AND (t.status!='succeeded' OR NOT EXISTS(SELECT 1 FROM runtime_events e
 WHERE e.session_id=t.session_id AND e.event_id=t.run_id||':agent:'||t.task_id AND e.recipient='main' AND e.status='delivered'))
 ORDER BY CASE t.status WHEN 'interrupted' THEN 0 WHEN 'succeeded' THEN 1 ELSE 2 END,t.rowid DESC LIMIT ?`, sessionID, runID, limit).Rows()
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var tasks []workerproto.AgentTask
	for rows.Next() {
		var raw []byte
		if err := rows.Scan(&raw); err != nil {
			return nil, err
		}
		var result workerproto.Result
		if err := json.Unmarshal(raw, &result); err != nil {
			return nil, err
		}
		if result.Task != nil {
			tasks = append(tasks, *result.Task)
		}
	}
	return tasks, rows.Err()
}

// Worker loss stops all its tasks, including those whose foreground run already
// ended. Persist the terminal trace instead of attempting side effects again.
func interruptAgentTasks(ctx context.Context, tx *gorm.DB, sessionID string) ([]Event, error) {
	rows, err := tx.WithContext(ctx).Raw(`SELECT t.session_id,t.data,t.background=0 AND t.parent_task_id!='' AND EXISTS(
 SELECT 1 FROM runtime_events e WHERE e.session_id=t.session_id AND e.run_id=t.run_id AND e.status='restart')
 FROM agent_tasks t WHERE t.status='started' AND (?='' OR t.session_id=?) ORDER BY t.rowid`, sessionID, sessionID).Rows()
	if err != nil {
		return nil, err
	}
	type pending struct {
		sessionID  string
		result     workerproto.Result
		restarting bool
	}
	var tasks []pending
	for rows.Next() {
		var item pending
		var data []byte
		if err := rows.Scan(&item.sessionID, &data, &item.restarting); err != nil {
			rows.Close()
			return nil, err
		}
		if err := json.Unmarshal(data, &item.result); err != nil {
			rows.Close()
			return nil, err
		}
		tasks = append(tasks, item)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	rows.Close()
	var events []Event
	for _, item := range tasks {
		item.result.Task.Status = "interrupted"
		if item.restarting {
			item.result.Task.InterruptedBy = "service_restart"
		}
		data, err := json.Marshal(item.result)
		if err != nil {
			return nil, err
		}
		if _, err := execSQL(ctx, tx, `UPDATE agent_tasks SET status='interrupted',data=? WHERE run_id=? AND task_id=?`, data, item.result.RunID, item.result.TaskID); err != nil {
			return nil, err
		}
		if _, err := appendUnknownTools(ctx, tx, item.sessionID, item.result.RunID, item.result.TaskID); err != nil {
			return nil, err
		}
		event, err := appendEvent(ctx, tx, item.sessionID, "agent_task", item.result)
		if err != nil {
			return nil, err
		}
		events = append(events, event)
	}
	return events, nil
}
