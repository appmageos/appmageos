// Wayfire plugin for check.py: keyboards that behave as plugged-in ones (a headless Wayfire has none).
#include <wayfire/core.hpp>
#include <wayfire/plugin.hpp>
#include <wayfire/plugins/common/shared-core-data.hpp>
#include <wayfire/plugins/ipc/ipc-method-repository.hpp>
extern "C"
{
#include <wlr/backend.h>
#include <wlr/interfaces/wlr_keyboard.h>
#include <wlr/types/wlr_seat.h>
}
#include <map>
#include <memory>

static const wlr_keyboard_impl IMPL = {"test-keyboard", nullptr};

class test_keyboards_t : public wf::plugin_interface_t
{
    wf::shared_data::ref_ptr_t<wf::ipc::method_repository_t> ipc;
    std::map<std::string, std::unique_ptr<wlr_keyboard>> keyboards;
    uint32_t time = 1;

  public:
    void init() override
    {
        ipc->register_method("test/plug", [this] (wf::json_t data)
        {
            const auto name = data["name"].as_string();
            auto& keyboard = keyboards[name];
            keyboard = std::make_unique<wlr_keyboard>();
            wlr_keyboard_init(keyboard.get(), &IMPL, name.c_str());
            wl_signal_emit_mutable(&wf::get_core().backend->events.new_input, &keyboard->base);
            return wf::ipc::json_ok();
        });
        ipc->register_method("test/unplug", [this] (wf::json_t data)
        {
            auto node = keyboards.extract(data["name"].as_string());
            wlr_keyboard_finish(node.mapped().get());
            return wf::ipc::json_ok();
        });
        ipc->register_method("test/key", [this] (wf::json_t data)
        {
            wlr_keyboard_key_event event{};
            event.time_msec = time++;
            event.keycode = data["code"].as_int();
            event.update_state = true;
            event.state = data["down"].as_bool() ? WL_KEYBOARD_KEY_STATE_PRESSED : WL_KEYBOARD_KEY_STATE_RELEASED;
            wlr_keyboard_notify_key(keyboards.at(data["name"].as_string()).get(), &event);
            return wf::ipc::json_ok();
        });
        // What the key types on each keyboard now, and the layout clients were told.
        ipc->register_method("test/typed", [this] (wf::json_t data)
        {
            wf::json_t answer;
            for (auto& [name, keyboard] : keyboards)
            {
                char text[16] = "";
                xkb_state_key_get_utf8(keyboard->xkb_state, data["code"].as_int() + 8, text, sizeof text);
                answer[name] = std::string(text);
                answer[name + ":group"] = static_cast<int64_t>(keyboard->modifiers.group);
            }
            return answer;
        });
    }

    void fini() override
    {
        for (auto& [_, keyboard] : keyboards)
            wlr_keyboard_finish(keyboard.get());
        keyboards.clear();
    }
};
DECLARE_WAYFIRE_PLUGIN(test_keyboards_t);
