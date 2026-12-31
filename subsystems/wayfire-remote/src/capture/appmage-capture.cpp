// appmage-capture: per-window capture and capture privacy for Wayfire.
//
// - Publishes the window list (ext-foreign-toplevel-list-v1) and per-window image
//   capture sources (ext-foreign-toplevel-image-capture-source-v1), so any
//   ext-image-copy-capture client can capture a single window: the screen-share
//   portal (xdg-desktop-portal-wlr 0.8+ offers "Window:" sources), streamd, Studio,
//   Screenshot. Wayfire 0.11 only offers whole-output sources.
// - Window frames come from the shared frame renderer: GPU render of the window's
//   surfaces, then wlroots copies into the client's buffer (dma-buf or shm).
//   Hidden windows (minimized, other workspace) keep drawing while captured.
// - Restricts every capture/window-list protocol to trusted programs (portal, shell,
//   AppMageOS services, grim/wf-recorder). Other apps go through the portal.
// - Offers a program in a container (a Box, a sandboxed app) window protocols only
//   (client-policy.hpp).
// - Takes the pointer out of the screen's picture again after a capture that showed it
//   (pointer-after-capture.hpp).
//
// Not unloadable: wlroots offers no way to remove these globals at runtime.

#include "../common/frame-renderer.hpp"
#include "client-policy.hpp"
#include "pointer-after-capture.hpp"

#include <wayfire/core.hpp>
#include <wayfire/plugin.hpp>
#include <wayfire/signal-definitions.hpp>
#include <wayfire/toplevel-view.hpp>
#include <wayfire/util.hpp>
#include <wayfire/plugins/common/shared-core-data.hpp>
#include <wayfire/plugins/ipc/ipc-method-repository.hpp>

extern "C"
{
#include <drm_fourcc.h>
#include <wlr/render/allocator.h>
#include <wlr/render/drm_format_set.h>
#include <wlr/render/swapchain.h>
#include <wlr/interfaces/wlr_ext_image_capture_source_v1.h>
#include <wlr/types/wlr_ext_foreign_toplevel_list_v1.h>
#include <wlr/types/wlr_ext_image_capture_source_v1.h>
#include <wlr/types/wlr_ext_image_copy_capture_v1.h>
}

#include <cstdlib>
#include <fstream>
#include <map>
#include <memory>
#include <set>
#include <string>
#include <unistd.h>
#include <vector>

namespace
{
constexpr const char *LIST_WINDOWS = "appmage-capture/list-windows";
constexpr const char *STATUS = "appmage-capture/status";
constexpr int CAPTURE_TICK_FPS = 60;
constexpr double KEEPALIVE_MS = 500.0; // re-send an idle window while a frame is requested

class toplevel_source_t;

// Plain C layout so the wlroots base pointer maps back to its owner.
struct source_holder_t
{
    wlr_ext_image_capture_source_v1 base;
    toplevel_source_t *self;
};

struct source_frame_event_t
{
    wlr_ext_image_capture_source_v1_frame_event base;
    wlr_buffer *buffer;
    timespec when;
};

int active_sessions = 0;

class toplevel_source_t
{
  public:
    explicit toplevel_source_t(wayfire_view view) : view(view), renderer(view)
    {
        holder.self = this;
        wlr_ext_image_capture_source_v1_init(&holder.base, &impl);
        update_constraints(true);
        renderer.on_dirty = [this] () { pending = true; };
    }

    ~toplevel_source_t()
    {
        renderer.stop_ticks();
        renderer.on_dirty = nullptr;
        if (started > 0)
        {
            active_sessions -= started;
        }

        wlr_ext_image_capture_source_v1_finish(&holder.base);
    }

    wlr_ext_image_capture_source_v1 *base()
    {
        return &holder.base;
    }

    wayfire_view get_view() const
    {
        return view;
    }

    int sessions() const
    {
        return started;
    }

  private:
    wayfire_view view;
    appmage::frame_renderer_t renderer;
    source_holder_t holder{};
    wf::auxilliary_buffer_t buffer;
    int started = 0;
    bool pending = true;
    bool frame_requested = false;
    timespec last_emit{0, 0};
    uint32_t width = 0, height = 0;

    static toplevel_source_t *from(wlr_ext_image_capture_source_v1 *base)
    {
        return reinterpret_cast<source_holder_t*>(base)->self;
    }

    // Advertise the size and the buffer formats a client may use: the output's own
    // swapchain format (dma-buf, with modifiers) plus the ARGB/XRGB fallbacks.
    void update_constraints(bool force)
    {
        // Advertise exactly the size the renderer will allocate: Wayfire truncates the box to whole logical
        // pixels before scaling, so computing it here (e.g. ceil(692.4 * 1.25) = 866 against 865) made every
        // copy fail on a size mismatch and the client never got a frame.
        auto box = renderer.bounding_box();
        if ((box.width <= 0) || (box.height <= 0))
        {
            return;
        }

        buffer.allocate(wf::dimensions(box), renderer.output_scale());
        const auto size = buffer.get_size();
        const uint32_t w = static_cast<uint32_t>(std::max(1, size.width));
        const uint32_t h = static_cast<uint32_t>(std::max(1, size.height));
        if (!force && (w == width) && (h == height))
        {
            return;
        }

        width  = w;
        height = h;
        auto& core = wf::get_core();
        wlr_drm_format_set fallback{};
        const wlr_drm_format *format = nullptr;
        auto *output = renderer.get_output();
        if (output && output->handle && output->handle->swapchain)
        {
            format = &output->handle->swapchain->format;
        } else
        {
            wlr_drm_format_set_add(&fallback, DRM_FORMAT_ARGB8888, DRM_FORMAT_MOD_LINEAR);
            format = wlr_drm_format_set_get(&fallback, DRM_FORMAT_ARGB8888);
        }

        if (auto *swapchain = wlr_swapchain_create(core.allocator, w, h, format))
        {
            wlr_ext_image_capture_source_v1_set_constraints_from_swapchain(&holder.base, swapchain,
                core.renderer);
            wlr_swapchain_destroy(swapchain);
        } else
        {
            holder.base.width  = w;
            holder.base.height = h;
        }

        wlr_drm_format_set_finish(&fallback);
        wl_signal_emit_mutable(&holder.base.events.constraints_update, nullptr);
    }

    void tick()
    {
        if ((started <= 0) || (!pending && !frame_requested))
        {
            return;
        }

        if (!pending)
        {
            // Nothing new. An idle window sends no damage, so a client that lost a frame (xdpw 0.8 can, when its
            // PipeWire stream pauses mid-copy) would wait forever. Re-send the window twice a second while a
            // frame is requested: it costs one render of an idle window and keeps encoders fed.
            timespec now;
            clock_gettime(CLOCK_MONOTONIC, &now);
            const double idle_ms = (now.tv_sec - last_emit.tv_sec) * 1000.0 + (now.tv_nsec - last_emit.tv_nsec) / 1e6;
            if (idle_ms < KEEPALIVE_MS)
            {
                return;
            }
        }

        pending = false;
        update_constraints(false);
        if (!renderer.render(buffer))
        {
            return;
        }

        auto *wlr_buf = buffer.get_buffer();
        if (!wlr_buf)
        {
            return;
        }

        pixman_region32_t damage;
        pixman_region32_init_rect(&damage, 0, 0, wlr_buf->width, wlr_buf->height);
        source_frame_event_t event{};
        event.base.damage = &damage;
        event.buffer = wlr_buf;
        clock_gettime(CLOCK_MONOTONIC, &event.when);
        last_emit = event.when;
        frame_requested = false;
        wl_signal_emit_mutable(&holder.base.events.frame, &event.base);
        pixman_region32_fini(&damage);
    }

    static void handle_start(wlr_ext_image_capture_source_v1 *base, bool)
    {
        auto *self = from(base);
        self->started++;
        active_sessions++;
        if (self->started == 1)
        {
            self->pending = true;
            self->renderer.start_ticks(CAPTURE_TICK_FPS, [self] () { self->tick(); });
        }
    }

    static void handle_stop(wlr_ext_image_capture_source_v1 *base)
    {
        auto *self = from(base);
        if (self->started <= 0)
        {
            return;
        }

        self->started--;
        active_sessions--;
        if (self->started == 0)
        {
            self->renderer.stop_ticks();
            self->buffer.free();
        }
    }

    static void handle_request_frame(wlr_ext_image_capture_source_v1 *base, bool schedule_frame)
    {
        auto *self = from(base);
        self->frame_requested = true;
        if (schedule_frame)
        {
            self->pending = true;
        }
    }

    static void handle_copy_frame(wlr_ext_image_capture_source_v1 *base,
        wlr_ext_image_copy_capture_frame_v1 *frame,
        wlr_ext_image_capture_source_v1_frame_event *base_event)
    {
        auto *event = reinterpret_cast<source_frame_event_t*>(base_event);
        if (wlr_ext_image_copy_capture_frame_v1_copy_buffer(frame, event->buffer, wf::get_core().renderer))
        {
            wlr_ext_image_copy_capture_frame_v1_ready(frame, WL_OUTPUT_TRANSFORM_NORMAL, &event->when);
        }
    }

    static inline const wlr_ext_image_capture_source_v1_interface impl = {
        .start = handle_start,
        .stop  = handle_stop,
        .request_frame = handle_request_frame,
        .copy_frame    = handle_copy_frame,
        .get_pointer_cursor = nullptr,
    };
};

// ── trusted clients ──────────────────────────────────────────────────────────────

const std::set<std::string> RESTRICTED_GLOBALS = {
    "zwlr_screencopy_manager_v1",
    "zwlr_export_dmabuf_manager_v1",
    "ext_image_copy_capture_manager_v1",
    "ext_output_image_capture_source_manager_v1",
    "ext_foreign_toplevel_image_capture_source_manager_v1",
    "ext_foreign_toplevel_list_v1",
    "zwlr_foreign_toplevel_manager_v1",
};

std::vector<std::string> trusted_prefixes = {
    "/usr/bin/shell",                    // desktop shell (window list for dock/panel)
    "/usr/lib/xdg-desktop-portal-wlr",   // screen-share portal: every other app goes through it
    "/usr/lib/xdg-desktop-portal",
    "/usr/bin/appmage-",                 // streamd and other AppMageOS native services
    "/usr/lib/appmage/",
    "/usr/bin/grim",
    "/usr/bin/wf-recorder",
};
bool restrict_clients = true;

struct client_trust_t
{
    pid_t pid;
    bool contained;
    bool trusted;
};
std::map<const wl_client*, client_trust_t> trust_cache;

void load_trust_config()
{
    if (const char *off = std::getenv("APPMAGE_CAPTURE_UNRESTRICTED"); off && (std::string(off) == "1"))
    {
        restrict_clients = false;
    }

    // One absolute path prefix per line; '#' starts a comment.
    std::ifstream file("/etc/appmage/capture-trusted-clients");
    std::string line;
    while (std::getline(file, line))
    {
        if (!line.empty() && (line[0] == '/'))
        {
            trusted_prefixes.push_back(line);
        }
    }
}

client_trust_t trust_of(const wl_client *client)
{
    pid_t pid = 0;
    uid_t uid = 0;
    gid_t gid = 0;
    wl_client_get_credentials(const_cast<wl_client*>(client), &pid, &uid, &gid);
    auto cached = trust_cache.find(client);
    if ((cached != trust_cache.end()) && (cached->second.pid == pid))
    {
        return cached->second;
    }

    // First where it runs: the path and the uid of a program in a container are the container's own.
    const bool contained = appmage::in_container(pid);
    bool trusted = !contained && (uid == 0);
    if (!trusted && !contained && (pid > 0))
    {
        char exe[4096];
        const auto link = "/proc/" + std::to_string(pid) + "/exe";
        ssize_t n = readlink(link.c_str(), exe, sizeof(exe) - 1);
        if (n > 0)
        {
            exe[n] = '\0';
            std::string path(exe);
            for (auto& prefix : trusted_prefixes)
            {
                if (path.rfind(prefix, 0) == 0)
                {
                    trusted = true;
                    break;
                }
            }

            if (!trusted)
            {
                LOGI("appmage-capture: hiding capture protocols from untrusted client ", path,
                    " (pid ", pid, "); it can use the screen-share portal");
            }
        }
    }

    if (trust_cache.size() > 512)
    {
        trust_cache.clear();
    }

    const client_trust_t trust{pid, contained, trusted};
    trust_cache[client] = trust;
    return trust;
}

bool global_filter(const wl_client *client, const wl_global *global, void*)
{
    const auto *iface = wl_global_get_interface(global);
    const auto trust  = trust_of(client);
    if (trust.contained)
    {
        return iface && appmage::CONTAINER_GLOBALS.count(iface->name);
    }

    if (!restrict_clients || !iface || !RESTRICTED_GLOBALS.count(iface->name))
    {
        return true;
    }

    return trust.trusted;
}

// ── plugin ───────────────────────────────────────────────────────────────────────

class appmage_capture_plugin_t : public wf::plugin_interface_t
{
    wf::shared_data::ref_ptr_t<wf::ipc::method_repository_t> ipc;
    wlr_ext_foreign_toplevel_list_v1 *toplevel_list = nullptr;
    wlr_ext_foreign_toplevel_image_capture_source_manager_v1 *source_manager = nullptr;
    wf::wl_listener_wrapper on_request;
    appmage::pointer_after_capture_t pointer_after_capture;

    struct window_t
    {
        wlr_ext_foreign_toplevel_handle_v1 *handle = nullptr;
        std::unique_ptr<toplevel_source_t> source;
    };

    std::map<wf::view_interface_t*, window_t> windows;
    static inline appmage_capture_plugin_t *instance = nullptr;

    static void fill_state(wayfire_view view, std::string& title, std::string& app_id,
        wlr_ext_foreign_toplevel_handle_v1_state& state)
    {
        title  = view->get_title();
        app_id = view->get_app_id();
        state.title  = title.c_str();
        state.app_id = app_id.c_str();
    }

    void add_view(wayfire_view view)
    {
        if (!wf::toplevel_cast(view) || windows.count(view.get()))
        {
            return;
        }

        std::string title, app_id;
        wlr_ext_foreign_toplevel_handle_v1_state state{};
        fill_state(view, title, app_id, state);
        auto *handle = wlr_ext_foreign_toplevel_handle_v1_create(toplevel_list, &state);
        if (!handle)
        {
            LOGE("appmage-capture: could not create a window handle");
            return;
        }

        handle->data = view.get();
        windows[view.get()].handle = handle;
    }

    void remove_view(wayfire_view view)
    {
        auto it = windows.find(view.get());
        if (it == windows.end())
        {
            return;
        }

        it->second.source.reset();
        if (it->second.handle)
        {
            wlr_ext_foreign_toplevel_handle_v1_destroy(it->second.handle);
        }

        windows.erase(it);
    }

    void update_view(wayfire_view view)
    {
        auto it = windows.find(view.get());
        if (it == windows.end())
        {
            return;
        }

        std::string title, app_id;
        wlr_ext_foreign_toplevel_handle_v1_state state{};
        fill_state(view, title, app_id, state);
        wlr_ext_foreign_toplevel_handle_v1_update_state(it->second.handle, &state);
    }

    static void handle_new_request(void *data)
    {
        auto *self = instance;
        if (!self)
        {
            return;
        }

        auto *request = static_cast<wlr_ext_foreign_toplevel_image_capture_source_manager_v1_request*>(data);
        auto *view_ptr = static_cast<wf::view_interface_t*>(request->toplevel_handle->data);
        auto it = self->windows.find(view_ptr);
        if (it == self->windows.end())
        {
            // closed window: wlroots answers with an inert source
            wlr_ext_foreign_toplevel_image_capture_source_manager_v1_request_accept(request, nullptr);
            return;
        }

        if (!it->second.source)
        {
            it->second.source = std::make_unique<toplevel_source_t>(view_ptr->self());
        }

        wlr_ext_foreign_toplevel_image_capture_source_manager_v1_request_accept(request,
            it->second.source->base());
    }

    wf::signal::connection_t<wf::view_mapped_signal> on_mapped = [this] (wf::view_mapped_signal *ev)
    {
        add_view(ev->view);
    };

    wf::signal::connection_t<wf::view_unmapped_signal> on_unmapped = [this] (wf::view_unmapped_signal *ev)
    {
        remove_view(ev->view);
    };

    wf::signal::connection_t<wf::view_title_changed_signal> on_title = [this] (wf::view_title_changed_signal *ev)
    {
        update_view(ev->view);
    };

    wf::signal::connection_t<wf::view_app_id_changed_signal> on_app_id =
        [this] (wf::view_app_id_changed_signal *ev)
    {
        update_view(ev->view);
    };

  public:
    void init() override
    {
        auto& core = wf::get_core();
        instance = this;
        load_trust_config();
        wl_display_set_global_filter(core.display, global_filter, nullptr);

        pointer_after_capture.start();
        toplevel_list  = wlr_ext_foreign_toplevel_list_v1_create(core.display, 1);
        source_manager = wlr_ext_foreign_toplevel_image_capture_source_manager_v1_create(core.display, 1);
        if (!toplevel_list || !source_manager)
        {
            LOGE("appmage-capture: could not create the window capture protocols");
            return;
        }

        on_request.set_callback(handle_new_request);
        on_request.connect(&source_manager->events.new_request);
        core.connect(&on_mapped);
        core.connect(&on_unmapped);
        core.connect(&on_title);
        core.connect(&on_app_id);
        for (auto& view : core.get_all_views())
        {
            if (view->is_mapped())
            {
                add_view(view);
            }
        }

        ipc->register_method(LIST_WINDOWS, [this] (wf::json_t)
        {
            auto list = wf::json_t::array();
            for (auto& [view_ptr, window] : windows)
            {
                wf::json_t w;
                w["view"]  = static_cast<int64_t>(view_ptr->get_id());
                w["identifier"] = window.handle->identifier ? window.handle->identifier : "";
                w["title"] = view_ptr->get_title();
                w["appId"] = view_ptr->get_app_id();
                w["capturing"] = window.source ? window.source->sessions() : 0;
                list.append(w);
            }

            wf::json_t response;
            response["result"]  = "ok";
            response["windows"] = list;
            return response;
        });
        ipc->register_method(STATUS, [] (wf::json_t)
        {
            wf::json_t response;
            response["result"] = "ok";
            response["windowCaptureSessions"] = active_sessions;
            response["restricted"] = restrict_clients;
            return response;
        });
        LOGI("appmage-capture: window capture ready (restricted=", restrict_clients, ")");
    }

    void fini() override
    {
        // Not unloadable (see is_unloadable); only reached at compositor shutdown. wlroots ends the program with an
        // error when somebody still listens to a part of it that it takes down.
        on_request.disconnect();
        pointer_after_capture.stop();
        instance = nullptr;
        ipc->unregister_method(LIST_WINDOWS);
        ipc->unregister_method(STATUS);
    }

    bool is_unloadable() override
    {
        return false;
    }
};
} // namespace

DECLARE_WAYFIRE_PLUGIN(appmage_capture_plugin_t)
