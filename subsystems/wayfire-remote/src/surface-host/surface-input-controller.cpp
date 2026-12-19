#include "surface-input-controller.hpp"
#include "surface-host-manager.hpp"
#include <wayfire/core.hpp>
#include <wayfire/seat.hpp>
#include <wayfire/toplevel.hpp>
#include <wayfire/nonstd/wlroots.hpp>
extern "C"
{
#include <wlr/types/wlr_seat.h>
}

namespace wf
{
namespace surface_host
{

surface_input_controller_t& surface_input_controller_t::instance()
{
    static surface_input_controller_t inst;
    return inst;
}

void surface_input_controller_t::init()
{
    on_button_event = [this] (wf::input_event_signal<wlr_pointer_button_event> *ev)
    {
        if (!ev || !ev->event || ev->event->state != WL_POINTER_BUTTON_STATE_PRESSED)
        {
            return;
        }

        auto cursor = wf::get_core().get_cursor_position();
        auto target_slot = surface_host_manager_t::instance().find_slot_at_point(cursor);
        if (target_slot)
        {
            focus_slot(target_slot);
        }
        else
        {
            auto view = wf::get_core().get_cursor_focus_view();
            if (view)
            {
                auto slot_by_view = surface_host_manager_t::instance().find_slot_by_bound_view(view);
                if (slot_by_view)
                {
                    focus_slot(slot_by_view);
                }
            }
        }
    };
    wf::get_core().connect(&on_button_event);
}

void surface_input_controller_t::fini()
{
    on_button_event.disconnect();
}

bool surface_input_controller_t::focus_slot(std::shared_ptr<surface_slot_t> slot)
{
    if (!slot || !slot->bound_view)
    {
        return false;
    }

    if (auto toplevel = wf::toplevel_cast(slot->bound_view))
    {
        toplevel->set_activated(true);
    }

    wf::get_core().seat->focus_view(slot->bound_view);
    if (slot->bound_view->get_root_node())
    {
        wf::get_core().seat->set_active_node(slot->bound_view->get_root_node(), wf::keyboard_focus_reason::USER);
    }

    if (auto surface = slot->bound_view->get_keyboard_focus_surface())
    {
        auto seat = wf::get_core().seat.get();
        auto pressed_keys = seat->get_pressed_keys();
        auto kbd = wlr_seat_get_keyboard(seat->seat);
        wlr_seat_keyboard_notify_enter(seat->seat, surface,
            pressed_keys.data(), pressed_keys.size(), kbd ? &kbd->modifiers : NULL);
    }

    slot->focused = true;
    return true;
}

bool surface_input_controller_t::unfocus_slot(std::shared_ptr<surface_slot_t> slot)
{
    if (!slot)
    {
        return false;
    }

    if (slot->bound_view)
    {
        if (auto toplevel = wf::toplevel_cast(slot->bound_view))
        {
            toplevel->set_activated(false);
        }
    }

    if (slot->focused && slot->host_view)
    {
        wf::get_core().seat->focus_view(slot->host_view);
        if (slot->host_view->get_root_node())
        {
            wf::get_core().seat->set_active_node(slot->host_view->get_root_node(), wf::keyboard_focus_reason::USER);
        }
    }

    slot->focused = false;
    return true;
}

} // namespace surface_host
} // namespace wf
