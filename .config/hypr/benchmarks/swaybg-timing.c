// Compiled when arming a desktop benchmark, loaded only by that login's swaybg.
// Record the first batch of frames, not subsequent display changes or image paths.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>
#include <unistd.h>

struct wl_display;
typedef struct _GdkPixbuf GdkPixbuf;
typedef struct _GError GError;
typedef struct _cairo cairo_t;

static int fd = -1;
static int painted;

static long long micros(clockid_t clock) {
    struct timespec t;
    clock_gettime(clock, &t);
    return (long long)t.tv_sec * 1000000 + t.tv_nsec / 1000;
}

static void mark(const char *event) {
    if (fd >= 0)
        dprintf(fd, "%s %lld %lld\n", event, micros(CLOCK_BOOTTIME), micros(CLOCK_PROCESS_CPUTIME_ID));
}

struct wl_display *wl_display_connect(const char *name) {
    __typeof__(&wl_display_connect) next = dlsym(RTLD_NEXT, "wl_display_connect");
    const char *path = getenv("SWAYBG_STARTUP_TRACE");
    if (path && fd < 0 && !painted)
        fd = open(path, O_WRONLY | O_APPEND | O_CLOEXEC | O_NOFOLLOW);
    mark("connect");
    return next(name);
}

GdkPixbuf *gdk_pixbuf_new_from_file(const char *path, GError **error) {
    __typeof__(&gdk_pixbuf_new_from_file) next = dlsym(RTLD_NEXT, "gdk_pixbuf_new_from_file");
    mark("load");
    GdkPixbuf *image = next(path, error);
    mark("loaded");
    return image;
}

void cairo_paint(cairo_t *cr) {
    __typeof__(&cairo_paint) next = dlsym(RTLD_NEXT, "cairo_paint");
    mark("paint");
    next(cr);
    mark("painted");
    painted = 1;
}

// swaybg 1.2.2 dispatches again after rendering all configured outputs.
int wl_display_dispatch(struct wl_display *display) {
    __typeof__(&wl_display_dispatch) next = dlsym(RTLD_NEXT, "wl_display_dispatch");
    if (painted && fd >= 0) {
        mark("submitted");
        close(fd);
        fd = -1;
    }
    return next(display);
}
