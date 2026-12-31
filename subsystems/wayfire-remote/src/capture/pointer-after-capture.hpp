#pragma once

// Gives the pointer back to the hardware after a capture that shows it.
//
// For a capture with the pointer, wlroots draws the pointer into the screen's own picture and keeps doing so when
// the capture has ended, until the pointer's image changes. In that time every picture and recording asked for
// without the pointer still has it. Nothing tells when a capture ends, so while one runs we look twice a second.

#include <map>
#include <memory>
#include <wayfire/core.hpp>
#include <wayfire/output.hpp>
#include <wayfire/output-layout.hpp>
#include <wayfire/signal-definitions.hpp>
#include <wayfire/util.hpp>

extern "C"
{
#include <wlr/types/wlr_cursor.h>
#include <wlr/types/wlr_output.h>
}

namespace appmage
{
class pointer_after_capture_t
{
    // Longer than the gap between two frames of a recorder that asks for each frame on its own.
    static constexpr uint32_t LOOK_MS = 500;

    std::map<wf::output_t*, std::unique_ptr<wf::wl_listener_wrapper>> frames;
    wf::wl_timer<true> look;

    static bool drawn_for_a_capture()
    {
        for (auto& output : wf::get_core().output_layout->get_outputs())
        {
            if (output->handle->software_cursor_locks > 0)
            {
                return true;
            }
        }

        return false;
    }

    /** False when there is nothing more to wait for. */
    bool give_back()
    {
        if (drawn_for_a_capture())
        {
            return true;
        }

        // Attaching the pointer to the screens again sets its image once more, whoever drew it.
        auto& core = wf::get_core();
        wlr_cursor_attach_output_layout(core.get_wlr_cursor(), core.output_layout->get_handle());
        return false;
    }

    void add(wf::output_t *output)
    {
        auto listener = std::make_unique<wf::wl_listener_wrapper>();
        listener->set_callback([this, output] (void*)
        {
            if ((output->handle->software_cursor_locks > 0) && !look.is_connected())
            {
                look.set_timeout(LOOK_MS, [this] { return give_back(); });
            }
        });
        listener->connect(&output->handle->events.precommit);
        frames[output] = std::move(listener);
    }

    wf::signal::connection_t<wf::output_added_signal> on_added = [this] (wf::output_added_signal *ev)
    {
        add(ev->output);
    };

    wf::signal::connection_t<wf::output_pre_remove_signal> on_removed = [this] (wf::output_pre_remove_signal *ev)
    {
        frames.erase(ev->output);
    };

  public:
    void start()
    {
        auto& layout = *wf::get_core().output_layout;
        for (auto& output : layout.get_outputs())
        {
            add(output);
        }

        layout.connect(&on_added);
        layout.connect(&on_removed);
    }

    /** Before wlroots takes the screens down: it accepts no listener then. */
    void stop()
    {
        on_added.disconnect();
        on_removed.disconnect();
        look.disconnect();
        frames.clear();
    }
};
}
