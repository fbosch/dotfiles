-- Linux Xwayland socket lifecycle. Arm before the first scan so no display is missed.
local ffi = require("ffi")
ffi.cdef([[
  int inotify_init1(int flags);
  int inotify_add_watch(int fd, const char *path, unsigned int mask);
  int pidfd_open(int pid, unsigned int flags);
  struct pollfd { int fd; short events; short revents; };
  int poll(struct pollfd *fds, unsigned long count, int timeout);
  long read(int fd, void *buf, unsigned long count);
  int close(int fd);
]])

local fd = ffi.C.inotify_init1(0)
assert(fd >= 0, "cannot open inotify")
local directory = arg[1] or "/tmp/.X11-unix"
local changes = 0x40 + 0x80 + 0x100 + 0x200 -- moved from/to, created, deleted
assert(ffi.C.inotify_add_watch(fd, directory, changes) >= 0, "cannot watch X11 sockets")
local events = ffi.new("uint8_t[8192]")
local fds = ffi.new("struct pollfd[3]")
fds[0].fd, fds[0].events = fd, 1
fds[1].fd, fds[1].events = 0, 1
fds[2].events = 1
io.output():setvbuf("line")
local reason = "ready"
local settle = true
while true do
	print(reason)
	local pid = tonumber(io.read("*l"))
	if not pid then
		break
	end
	local watcher = pid > 0 and ffi.C.pidfd_open(pid, 0) or -1
	fds[2].fd = watcher
	-- Gamescope can reserve the socket before starting Xwayland. Recheck once
	-- after the initial notification, then block until the next lifecycle event.
	local timeout = settle and 1500 or -1
	if pid > 0 and watcher < 0 then
		timeout = 1000
	end
	local count = ffi.C.poll(fds, 3, timeout)
	if watcher >= 0 then
		ffi.C.close(watcher)
	end
	assert(count >= 0, "display event poll failed")
	if fds[1].revents ~= 0 then
		break
	end
	settle = fds[0].revents ~= 0
	if settle then
		assert(ffi.C.read(fd, events, ffi.sizeof(events)) > 0, "display watch closed")
		reason = "display"
	elseif fds[2].revents ~= 0 then
		reason = "watcher-exit"
	else
		reason = "recheck"
	end
end
