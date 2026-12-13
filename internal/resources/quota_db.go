package resources

import (
	"context"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	gormsqlite "gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
	"vista/internal/sqliteconn"
)

// This metadata belongs to the Library, not to the Server's reference store
// or to a DOFS namespace. Server and Workers use the same publication lock.
// A handle lives for just one operation; there is no process-local authority.
func (l Library) quotaPath() string {
	return filepath.Join(l.StateDir, "resource-quota.sqlite")
}

func (l Library) withQuotaDB(ctx context.Context, fn func(*gorm.DB) error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	path, err := filepath.Abs(l.quotaPath())
	if err != nil {
		return err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	path = filepath.ToSlash(path)
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	query := url.Values{"_pragma": {"busy_timeout=5000"}}
	dsn := (&url.URL{Scheme: "file", Path: path, RawQuery: query.Encode()}).String()
	raw, err := sqliteconn.Open(dsn)
	if err != nil {
		return err
	}
	defer raw.Close()
	raw.SetMaxOpenConns(1)
	db, err := gorm.Open(gormsqlite.Dialector{DriverName: sqliteconn.Name, Conn: raw}, &gorm.Config{
		DisableAutomaticPing: true, SkipDefaultTransaction: true, Logger: logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		return err
	}
	db = db.WithContext(ctx)
	if err := db.Transaction(initQuotaSchema); err != nil {
		return err
	}
	return fn(db)
}

func initQuotaSchema(tx *gorm.DB) error {
	for _, query := range []string{
		`CREATE TABLE IF NOT EXISTS quota_accounts (
			backend_id TEXT PRIMARY KEY, capacity INTEGER NOT NULL CHECK(capacity>=0),
			revision INTEGER NOT NULL CHECK(revision>=0), used INTEGER NOT NULL CHECK(used>=0),
			dirty INTEGER NOT NULL, pending_hash TEXT NOT NULL, pending_bytes INTEGER NOT NULL CHECK(pending_bytes>=0),
			pending_id TEXT NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS quota_reservations (
			id TEXT PRIMARY KEY, backend_id TEXT NOT NULL, epoch INTEGER NOT NULL CHECK(epoch>0),
			bytes INTEGER NOT NULL CHECK(bytes>=0), published TEXT NOT NULL)`,
		`CREATE INDEX IF NOT EXISTS quota_by_backend ON quota_reservations(backend_id, published)`,
	} {
		if err := tx.Exec(query).Error; err != nil {
			return err
		}
	}
	return nil
}
