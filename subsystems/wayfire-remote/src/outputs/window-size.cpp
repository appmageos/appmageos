#include "window-size.hpp"
#include "window-size-rule.hpp"

#include <sys/stat.h>
#include <unistd.h>
#include <xf86drm.h>
#include <xf86drmMode.h>

#include <map>
#include <string>
#include <vector>

#include <wayfire/config-backend.hpp>
#include <wayfire/config/section.hpp>
#include <wayfire/core.hpp>
#include <wayfire/output-layout.hpp>
#include <wayfire/output.hpp>
#include <wayfire/signal-definitions.hpp>
#include <wayfire/util.hpp>
#include <wayfire/util/log.hpp>

extern "C"
{
#include <wlr/backend/drm.h>
#include <wlr/backend/session.h>
#include <wlr/types/wlr_output.h>
}

namespace wf::window_size
{
namespace
{
/** While a window is being resized the news come one after the other; the last one counts. */
constexpr uint32_t SETTLE_MS = 100;
/**
 * For a size that came from elsewhere, for example `wlr-randr`. Longer than Settings needs between showing a chosen size
 * and writing it down, so that a choice isn't undone in between.
 */
constexpr uint32_t OTHERS_MS = 1000;

struct offer_t
{
    extent_t size;
    int32_t refresh = 0; // mHz
};

/** The first mode the kernel offers for this screen now. Zero when it can't say. */
offer_t offered(wlr_output *handle)
{
    offer_t offer;
    // Owned by the caller; the compositor's own file of the card isn't reachable from here.
    const int fd = wlr_drm_backend_get_non_master_fd(handle->backend);
    if (fd < 0)
    {
        return offer;
    }

    if (auto *connector = drmModeGetConnector(fd, wlr_drm_connector_get_id(handle)))
    {
        if ((connector->connection == DRM_MODE_CONNECTED) && (connector->count_modes > 0))
        {
            int pick = 0;
            for (int i = connector->count_modes - 1; i >= 0; i--)
            {
                pick = (connector->modes[i].type & DRM_MODE_TYPE_PREFERRED) ? i : pick;
            }

            const auto& mode = connector->modes[pick];
            offer.size = {mode.hdisplay, mode.vdisplay};
            if (mode.htotal && mode.vtotal)
            {
                offer.refresh = int32_t(uint64_t(mode.clock) * 1000000 / mode.htotal / mode.vtotal);
            }
        }

        drmModeFreeConnector(connector);
    }

    close(fd);
    return offer;
}

std::string chosen_mode(wlr_output *handle)
{
    auto section = wf::get_core().config_backend->get_output_section(handle);
    auto option  = section ? section->get_option_or("mode") : nullptr;
    return option ? option->get_value_str() : "";
}

/** The graphics card this screen belongs to, among the devices of the session. */
wlr_device *card_of(wlr_output *handle)
{
    const int fd = wlr_drm_backend_get_non_master_fd(handle->backend);
    struct stat info;
    const bool known = (fd >= 0) && (fstat(fd, &info) == 0);
    if (fd >= 0)
    {
        close(fd);
    }

    wlr_device *device;
    wl_list_for_each(device, &wf::get_core().session->devices, link)
    {
        if (known && (device->dev == info.st_rdev))
        {
            return device;
        }
    }

    return nullptr;
}

/**
 * The news of one graphics card. Only cards are listened to: the session's other devices are keyboards and mice, which
 * are closed whenever another account or console comes to the front, and wlroots ends the compositor when somebody
 * still listens to a device that is being closed. A card is closed after its backend has said that it ends.
 */
struct card_t
{
    wlr_backend *backend;
    wf::wl_listener_wrapper changed, ended;
};
}

struct window_size_t::impl
{
    std::vector<std::unique_ptr<card_t>> cards;
    wf::wl_listener_wrapper returned;
    wf::wl_timer<false> settle, others;
    std::map<std::string, extent_t> refused;

    /** A screen that comes on again may have missed a change while it was off; and see OTHERS_MS. */
    wf::signal::connection_t<wf::output_configuration_changed_signal> on_changed =
        [this] (wf::output_configuration_changed_signal *ev)
    {
        if ((ev->changed_fields & (OUTPUT_SOURCE_CHANGE | OUTPUT_MODE_CHANGE)) && (ev->state.source == OUTPUT_IMAGE_SOURCE_SELF))
        {
            others.set_timeout(OTHERS_MS, [this] { follow(); });
        }
    };

    /** The person may have given the choice back to us. */
    wf::signal::connection_t<wf::reload_config_signal> on_settings = [this] (wf::reload_config_signal*)
    {
        soon(); // the file is read by now: a chosen size is known
    };

    wf::signal::connection_t<wf::output_added_signal> on_added = [this] (wf::output_added_signal *ev)
    {
        watch(ev->output);
    };

    void watch(wf::output_t *output)
    {
        if (is_virtual(output->handle->name) && wlr_output_is_drm(output->handle))
        {
            output->connect(&on_changed);
            listen(output->handle);
        }
    }

    void listen(wlr_output *handle)
    {
        for (auto& card : cards)
        {
            if (card->backend == handle->backend)
            {
                return;
            }
        }

        auto *device = card_of(handle);
        if (!device)
        {
            LOGW("window size: no graphics card found for ", handle->name);
            return;
        }

        auto card  = std::make_unique<card_t>();
        auto *self = card.get();
        self->backend = handle->backend;
        self->changed.set_callback([this] (void*) { soon(); });
        self->ended.set_callback([self] (void*)
        {
            self->changed.disconnect();
            self->ended.disconnect();
            self->backend = nullptr;
        });
        self->changed.connect(&device->events.change);
        self->ended.connect(&handle->backend->events.destroy);
        cards.push_back(std::move(card));
    }

    void soon()
    {
        settle.set_timeout(SETTLE_MS, [this] { follow(); });
    }

    void follow()
    {
        if (!wf::get_core().session->active)
        {
            return; // Another account or console is in front, and the card is its: asked again when we are back.
        }

        auto& layout = *wf::get_core().output_layout;
        for (auto *output : layout.get_outputs())
        {
            auto *handle = output->handle;
            const std::string name = handle->name;
            if (!is_virtual(name) || !wlr_output_is_drm(handle))
            {
                continue;
            }

            auto configuration = layout.get_current_configuration();
            auto entry = configuration.find(handle);
            if ((entry == configuration.end()) || (entry->second.source != OUTPUT_IMAGE_SOURCE_SELF))
            {
                continue;
            }

            const offer_t offer = offered(handle);
            if (!should_change(name, chosen_mode(handle), {handle->width, handle->height}, offer.size, refused[name]))
            {
                continue;
            }

            auto& state = entry->second;
            state.mode.width   = offer.size.width;
            state.mode.height  = offer.size.height;
            state.mode.refresh = offer.refresh;
            state.uses_custom_mode = true;
            const bool done = layout.apply_configuration(configuration) && (handle->width == offer.size.width) &&
                (handle->height == offer.size.height);
            // Asked once for each size: a card that refuses one isn't asked again and again.
            refused[name] = done ? extent_t{} : offer.size;
            if (!done)
            {
                LOGW("window size: ", name, " doesn't take ", offer.size.width, "x", offer.size.height);
            }
        }
    }
};

window_size_t::window_size_t() = default;
window_size_t::~window_size_t() = default;

void window_size_t::init()
{
    auto *session = wf::get_core().session;
    if (!session)
    {
        return; // inside another desktop: that one decides our size
    }

    priv = std::make_unique<impl>();
    auto& layout = *wf::get_core().output_layout;
    layout.connect(&priv->on_added);
    for (auto *output : layout.get_outputs())
    {
        priv->watch(output);
    }

    priv->returned.set_callback([this] (void*) { priv->soon(); });
    priv->returned.connect(&session->events.active);
    wf::get_core().connect(&priv->on_settings);
    priv->soon();
}

void window_size_t::fini()
{
    priv.reset();
}
}
