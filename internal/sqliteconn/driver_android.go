package sqliteconn

import (
	"database/sql"
	"database/sql/driver"
	"fmt"
	"net/url"
	"strings"

	"github.com/mattn/go-sqlite3"
)

const Name = "vista_sqlite_android"

// Android's app sandbox disallows legacy Linux syscalls used by the pure-Go
// driver. The same SQLite schema runs through the NDK's Bionic libc instead.
var functions []func(*sqlite3.SQLiteConn) error

func init() {
	sql.Register(Name, &sqlite3.SQLiteDriver{ConnectHook: func(conn *sqlite3.SQLiteConn) error {
		for _, register := range functions {
			if err := register(conn); err != nil {
				return err
			}
		}
		return nil
	}})
}

func Open(dsn string) (*sql.DB, error) {
	u, err := url.Parse(dsn)
	if err != nil {
		return nil, err
	}
	query := u.Query()
	for _, item := range query["_pragma"] {
		name, value, ok := strings.Cut(item, "=")
		if !ok {
			return nil, fmt.Errorf("invalid SQLite pragma: %s", item)
		}
		switch name {
		case "busy_timeout", "foreign_keys", "cache_size", "query_only":
			query.Set("_"+name, value)
		default:
			return nil, fmt.Errorf("unsupported Android SQLite pragma: %s", name)
		}
	}
	query.Del("_pragma")
	u.RawQuery = query.Encode()
	return sql.Open(Name, u.String())
}

func RegisterDeterministic(name string, arity int, fn func([]driver.Value) (driver.Value, error)) {
	var callback any
	switch arity {
	case 1:
		callback = func(a driver.Value) (driver.Value, error) { return fn([]driver.Value{a}) }
	case 2:
		callback = func(a, b driver.Value) (driver.Value, error) { return fn([]driver.Value{a, b}) }
	default:
		panic("unsupported deterministic SQLite function arity")
	}
	functions = append(functions, func(conn *sqlite3.SQLiteConn) error { return conn.RegisterFunc(name, callback, true) })
}
