#define WLR_USE_UNSTABLE
#include <wlr/backend.h>
#include <wlr/render/wlr_renderer.h>
#include <wlr/types/wlr_compositor.h>
#include <wlr/types/wlr_seat.h>
#include <wlr/types/wlr_subcompositor.h>
#include <wlr/types/wlr_viewporter.h>
#include <wlr/types/wlr_xdg_shell.h>

static struct wl_listener created, committed, destroyed;
static struct wlr_xdg_toplevel *view;

static void commit(struct wl_listener *listener, void *data) {
    if (view->base->initial_commit) {
        wlr_xdg_toplevel_set_size(view, 1440, 900);
        wlr_xdg_toplevel_set_activated(view, true);
    }
    struct timespec time;
    clock_gettime(CLOCK_MONOTONIC, &time);
    wlr_surface_send_frame_done(view->base->surface, &time);
}

static void cleanup(struct wl_listener *listener, void *data) {
    wl_list_remove(&committed.link);
    wl_list_remove(&destroyed.link);
}

static void create(struct wl_listener *listener, void *data) {
    view = data;
    destroyed.notify = cleanup;
    wl_signal_add(&view->events.destroy, &destroyed);
    committed.notify = commit;
    wl_signal_add(&view->base->surface->events.commit, &committed);
}

int main(void) {
    struct wl_display *display = wl_display_create();
    struct wlr_backend *backend = wlr_backend_autocreate(wl_display_get_event_loop(display), NULL);
    if (!backend) return 2;
    struct wlr_renderer *renderer = wlr_renderer_autocreate(backend);
    if (!renderer || !wlr_renderer_init_wl_display(renderer, display)) return 3;
    wlr_compositor_create(display, 6, renderer);
    wlr_subcompositor_create(display);
    wlr_viewporter_create(display);
    wlr_seat_create(display, "headless");
    struct wlr_xdg_shell *shell = wlr_xdg_shell_create(display, 6);
    if (!shell) return 4;
    created.notify = create;
    wl_signal_add(&shell->events.new_toplevel, &created);
    if (!wlr_backend_start(backend) || wl_display_add_socket(display, "wayland-parent")) return 5;
    wl_display_run(display);
    return 0;
}
