/* Preloaded into the compositor by picture.py: a graphics card that shows nothing wider than 8192 pixels. Headless
 * outputs take any size, so the refusal of a real driver is put in where wlroots asks it. */
#define _GNU_SOURCE
#define WLR_USE_UNSTABLE
#include <dlfcn.h>
#include <wlr/backend.h>
#include <wlr/types/wlr_output.h>
#include <wlr/types/wlr_output_swapchain_manager.h>

bool wlr_output_swapchain_manager_prepare(struct wlr_output_swapchain_manager *manager,
    const struct wlr_backend_output_state *states, size_t count)
{
    for (size_t i = 0; i < count; i++) {
        const struct wlr_output_state *s = &states[i].base;
        if (s->enabled && (s->mode ? s->mode->width : s->custom_mode.width) > 8192) {
            return false;
        }
    }
    bool (*real)(struct wlr_output_swapchain_manager *, const struct wlr_backend_output_state *, size_t) =
        dlsym(RTLD_NEXT, "wlr_output_swapchain_manager_prepare");
    return real(manager, states, count);
}
