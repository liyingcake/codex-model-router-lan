export class EventBus {
  constructor({ maxRecent = 500 } = {}) {
    this.maxRecent = maxRecent;
    this.clients = new Set();
    this.recent = [];
    this.heartbeat = setInterval(() => {
      for (const res of this.clients) {
        res.write(": heartbeat\n\n");
      }
    }, 15_000);
    this.heartbeat.unref();
  }

  subscribe(res) {
    this.clients.add(res);
    res.write(
      `event: connected\ndata: ${JSON.stringify({
        time: new Date().toISOString(),
        type: "connected",
      })}\n\n`,
    );
  }

  unsubscribe(res) {
    this.clients.delete(res);
  }

  broadcast(event) {
    const payload = {
      time: new Date().toISOString(),
      ...event,
    };
    this.recent.push(payload);
    if (this.recent.length > this.maxRecent) {
      this.recent.splice(0, this.recent.length - this.maxRecent);
    }

    const frame = `event: ${payload.type || "message"}\ndata: ${JSON.stringify(
      payload,
    )}\n\n`;
    for (const client of this.clients) {
      client.write(frame);
    }
    return payload;
  }

  log(level, message, details = {}) {
    return this.broadcast({
      type: "log",
      level,
      message,
      ...details,
    });
  }

  getRecent(limit = 200) {
    return this.recent.slice(-Math.max(1, Math.min(limit, 500)));
  }

  close() {
    clearInterval(this.heartbeat);
    for (const client of this.clients) client.end();
    this.clients.clear();
  }
}
