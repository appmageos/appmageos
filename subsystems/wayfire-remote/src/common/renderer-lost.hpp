#pragma once

#include <cstdlib>

#include <wayfire/core.hpp>
#include <wayfire/util.hpp>
#include <wayfire/util/log.hpp>

extern "C"
{
#include <wlr/render/wlr_renderer.h>
}

namespace wf::renderer_lost
{
/**
 * The last resort of Graphics Memory Protection (project/docs/architecture/specs/graphics-memory-protection.md, 3.3).
 *
 * When the graphics driver gives up the compositor's context, wlroots reports it with this signal and refuses the frame.
 * Wayfire 0.11 draws into the refused frame anyway and crashes (scripts/test/renderer-lost shows it). The session is over
 * either way, so end it here, inside the signal: anything later comes after the crash. The log then names the reason, and
 * no crash dump is written to a disk that may be slow. The kernel and logind release the screen as after any exit.
 *
 * This ends every app, unsaved work included. It must only ever follow the real signal, never a limit or a guess.
 */
class listener_t
{
  public:
    void connect()
    {
        on_lost.set_callback([] (void*)
        {
            LOGE("graphics context lost: ending the session, because no further picture can be drawn");
            // Not exit(): its clean-up would use the renderer that is gone.
            std::_Exit(EXIT_FAILURE);
        });
        on_lost.connect(&wf::get_core().renderer->events.lost);
    }

    /** wlroots asserts that nobody listens any more when the renderer is destroyed. */
    void disconnect()
    {
        on_lost.disconnect();
    }

  private:
    wf::wl_listener_wrapper on_lost;
};
}
