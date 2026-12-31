#include "picture-support.hpp"

#include <drm_fourcc.h>

#include <wayfire/core.hpp>
#include <wayfire/output-layout.hpp>
#include <wayfire/output.hpp>

extern "C"
{
#include <wlr/types/wlr_output.h>
}

namespace wf::picture_support
{
namespace
{
bool is_ten_bit(uint32_t format)
{
    return (format == DRM_FORMAT_XRGB2101010) || (format == DRM_FORMAT_XBGR2101010);
}

/** Asks the driver whether it would show 10 bits per colour. Nothing on the screen changes. */
bool takes_ten_bit(wlr_output *handle)
{
    for (const uint32_t format : {DRM_FORMAT_XRGB2101010, DRM_FORMAT_XBGR2101010})
    {
        wlr_output_state state;
        wlr_output_state_init(&state);
        wlr_output_state_set_render_format(&state, format);
        const bool ok = wlr_output_test_state(handle, &state);
        wlr_output_state_finish(&state);
        if (ok)
        {
            return true;
        }
    }

    return false;
}

wf::json_t choice(bool supported, bool on)
{
    wf::json_t answer;
    answer["supported"] = supported;
    answer["on"] = on;
    return answer;
}
}

wf::json_t list()
{
    wf::json_t outputs;
    for (auto *output : wf::get_core().output_layout->get_outputs())
    {
        auto *handle = output->handle;
        const bool ten_bit = is_ten_bit(handle->render_format);
        wf::json_t entry;
        entry["vrr"]    = choice(handle->adaptive_sync_supported, handle->adaptive_sync_status == WLR_OUTPUT_ADAPTIVE_SYNC_ENABLED);
        entry["tenBit"] = choice(ten_bit || takes_ten_bit(handle), ten_bit);
        outputs[std::string(handle->name)] = entry;
    }

    wf::json_t answer;
    answer["outputs"] = outputs;
    return answer;
}
}
