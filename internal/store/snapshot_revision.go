package store

import (
	"context"
	"database/sql"
	"errors"
	"net/url"
	"sync"

	"vista/internal/sqliteconn"
)

// SQLite data_version compares commits on one fixed connection, not different
// connections from a pool. The observer never opens a long read transaction.
type snapshotObserver struct {
	mu     sync.Mutex
	dsn    string
	db     *sql.DB
	conn   *sql.Conn
	closed bool
	epoch  uint64
}

type SnapshotRevision struct{ Epoch, DataVersion uint64 }

func newSnapshotObserver(path string) *snapshotObserver {
	dsn, err := sqliteDSN(path, url.Values{"mode": {"ro"}, "_pragma": {"busy_timeout=100", "query_only=ON", "cache_size=-128"}})
	if err != nil {
		return nil
	}
	return &snapshotObserver{dsn: dsn}
}

func (s *Store) SnapshotRevision(ctx context.Context) (SnapshotRevision, bool) {
	o := s.snapshotObserver
	if o == nil {
		return SnapshotRevision{}, false
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.closed || ctx.Err() != nil {
		return SnapshotRevision{}, false
	}
	if o.conn == nil {
		if o.db == nil {
			var err error
			o.db, err = sqliteconn.Open(o.dsn)
			if err != nil {
				return SnapshotRevision{}, false
			}
			o.db.SetMaxOpenConns(1)
		}
		var err error
		o.conn, err = o.db.Conn(ctx)
		if err != nil {
			return SnapshotRevision{}, false
		}
		o.epoch++
	}
	var revision uint64
	if err := o.conn.QueryRowContext(ctx, "PRAGMA data_version").Scan(&revision); err != nil {
		_ = o.conn.Close()
		o.conn = nil
		return SnapshotRevision{}, false
	}
	return SnapshotRevision{o.epoch, revision}, true
}

func (o *snapshotObserver) close() error {
	if o == nil {
		return nil
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	o.closed = true
	var connErr, dbErr error
	if o.conn != nil {
		connErr = o.conn.Close()
		if errors.Is(connErr, sql.ErrConnDone) {
			connErr = nil
		}
	}
	if o.db != nil {
		dbErr = o.db.Close()
	}
	return errors.Join(connErr, dbErr)
}
