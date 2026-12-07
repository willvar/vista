package server

import (
	"crypto/rand"
	"encoding/hex"
	"net"
	"sync"
)

// AppListener owns an embedded app's loopback transport, not its Server. On
// iOS, suspension can reclaim a listening socket without notifying Accept.
// Close it before suspension and bind the same origin again on activation.
type AppListener struct {
	mu      sync.Mutex
	ready   *sync.Cond
	addr    *net.TCPAddr
	socket  *net.TCPListener
	clients map[*appConn]struct{}
	token   string
	closed  bool
}

// ListenLocalAppSocket keeps the embedded WebUI's origin stable across starts.
// It is independent of the port configured for a standalone Vista service.
func ListenLocalAppSocket() (*net.TCPListener, error) {
	return net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 5186})
}

func ListenLocalApp() (*AppListener, error) {
	socket, err := ListenLocalAppSocket()
	if err != nil {
		return nil, err
	}
	return newAppListener(socket), nil
}

func newAppListener(socket *net.TCPListener) *AppListener {
	l := &AppListener{addr: socket.Addr().(*net.TCPAddr), clients: make(map[*appConn]struct{})}
	l.ready = sync.NewCond(&l.mu)
	l.bind(socket)
	return l
}

func (l *AppListener) bind(socket *net.TCPListener) {
	var secret [32]byte
	rand.Read(secret[:])
	l.socket, l.token = socket, hex.EncodeToString(secret[:])
	l.ready.Broadcast()
}

func (l *AppListener) Addr() net.Addr { return l.addr }
func (l *AppListener) Port() int      { return l.addr.Port }

func (l *AppListener) Token() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.token
}

func (l *AppListener) Resume() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return net.ErrClosed
	}
	if l.socket != nil {
		return nil
	}
	socket, err := net.ListenTCP("tcp4", l.addr)
	if err != nil {
		return err
	}
	l.bind(socket)
	return nil
}

func (l *AppListener) Pause() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.pause()
}

func (l *AppListener) pause() {
	if l.socket == nil {
		return
	}
	socket := l.socket
	l.socket, l.token = nil, ""
	_ = socket.Close()
	// Retire old HTTP connections too, so WebKit does not reuse a reclaimed
	// socket. Workers and committed state do not belong to these connections.
	for c := range l.clients {
		_ = c.Conn.Close()
	}
	clear(l.clients)
}

func (l *AppListener) Close() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.closed = true
	l.pause()
	l.ready.Broadcast()
	return nil
}

func (l *AppListener) Accept() (net.Conn, error) {
	for {
		l.mu.Lock()
		for l.socket == nil && !l.closed {
			l.ready.Wait()
		}
		socket := l.socket
		l.mu.Unlock()
		if socket == nil {
			return nil, net.ErrClosed
		}
		conn, err := socket.AcceptTCP()
		l.mu.Lock()
		current := l.socket == socket
		if current && err == nil {
			c := &appConn{Conn: conn, listener: l}
			l.clients[c] = struct{}{}
			l.mu.Unlock()
			return c, nil
		}
		l.mu.Unlock()
		if conn != nil {
			_ = conn.Close()
		}
		if current {
			return nil, err
		}
		// The lifecycle closed or replaced this socket, not the Server.
	}
}

type appConn struct {
	net.Conn
	listener *AppListener
}

func (c *appConn) Close() error {
	err := c.Conn.Close()
	c.listener.mu.Lock()
	delete(c.listener.clients, c)
	c.listener.mu.Unlock()
	return err
}
