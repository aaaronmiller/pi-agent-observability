# A client that never reads: each round it opens five event streams on sockets with a tiny receive buffer, keeps every
# old socket open, and has the server send far more than a stream's budget. Prints the server's resident memory (MB) after each round.
# Usage: python3 slow-streams.py <port> <server pid> <token> <rounds>
import http.client, json, socket, sys, time

port, pid, token, rounds = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3], int(sys.argv[4])


def rss():
    for line in open(f"/proc/{pid}/status"):
        if line.startswith("VmRSS"):
            return int(line.split()[1]) / 1024


def open_stream():
    s = socket.socket()
    s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 2048)
    s.connect(("127.0.0.1", port))
    s.send(f"GET /events/stream HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n".encode())
    return s


held, seq = [], 0
for r in range(rounds):
    held += [open_stream() for _ in range(5)]
    time.sleep(0.3)
    for _ in range(60):  # 5.4 MB: over each stream's 4 MB default budget
        seq += 1
        body = json.dumps([{"event_id": f"slow-{seq}", "type": "custom", "session_id": "s", "seq": seq, "ts": "2026-11-27T10:00:00.000Z", "cwd": "", "pool": "default", "tags": [], "payload": {"f": "y" * 90000}}])
        c = http.client.HTTPConnection("127.0.0.1", port)
        c.request("POST", "/events", body, {"authorization": f"Bearer {token}", "content-type": "application/json"})
        c.getresponse().read()
        c.close()
    time.sleep(0.3)
    print(round(rss()), flush=True)
