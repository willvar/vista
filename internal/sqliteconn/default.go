//go:build !android

// Package sqliteconn keeps Vista's SQLite connection policy independent of
// the platform's SQLite implementation.
package sqliteconn

import (
	"database/sql"
	"database/sql/driver"

	"modernc.org/sqlite"
)

const Name = "sqlite"

func Open(dsn string) (*sql.DB, error) { return sql.Open(Name, dsn) }

func RegisterDeterministic(name string, arity int, fn func([]driver.Value) (driver.Value, error)) {
	sqlite.MustRegisterDeterministicScalarFunction(name, int32(arity),
		func(_ *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) { return fn(args) })
}
