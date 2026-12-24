#include "mirror-shape.hpp"
#include "picture-box.hpp"

#include <wayfire/core.hpp>
#include <wayfire/output.hpp>
#include <wayfire/output-layout.hpp>
#include <wayfire/render-manager.hpp>
#include <wayfire/signal-definitions.hpp>
#include <wayfire/util.hpp>
#include <wayfire/util/log.hpp>

#include <map>
#include <string>

extern "C"
{
#include <wlr/render/drm_syncobj.h>
#include <wlr/render/pass.h>
#include <wlr/render/wlr_renderer.h>
#include <wlr/render/wlr_texture.h>
#include <wlr/types/wlr_buffer.h>
#include <wlr/types/wlr_output.h>
#include <wlr/util/transform.h>
}

namespace wf::mirror_shape
{
namespace
{
/** One monitor that shows another one's picture. */
class copy_t
{
  public:
    copy_t(wlr_output *source, wlr_output *copy) : source(source), copy(copy)
    {
        on_source_commit.set_callback([this] (void *data)
        {
            keep(static_cast<wlr_output_event_commit*>(data)->state);
        });
        on_copy_precommit.set_callback([this] (void *data)
        {
            // The state is the one about to be committed, not a copy of it.
            draw(const_cast<wlr_output_state*>(static_cast<wlr_output_event_precommit*>(data)->state));
        });
        // Nothing may listen to an output that is gone; wlroots asserts it.
        on_source_destroy.set_callback([this] (void*) { stop(); });
        on_copy_destroy.set_callback([this] (void*) { stop(); });
        on_source_destroy.connect(&source->events.destroy);
        on_copy_destroy.connect(&copy->events.destroy);
        on_source_commit.connect(&source->events.commit);
        on_copy_precommit.connect(&copy->events.precommit);
    }

    copy_t(const copy_t&) = delete;
    copy_t& operator =(const copy_t&) = delete;

    ~copy_t()
    {
        release();
    }

    wlr_output *const source;
    wlr_output *const copy;

    bool stopped = false;

  private:
    void stop()
    {
        stopped = true;
        release();
        on_source_commit.disconnect();
        on_copy_precommit.disconnect();
        on_source_destroy.disconnect();
        on_copy_destroy.disconnect();
    }

    void release()
    {
        if (frame)
        {
            wlr_buffer_unlock(frame);
            frame = nullptr;
        }

        if (timeline)
        {
            wlr_drm_syncobj_timeline_unref(timeline);
            timeline = nullptr;
        }
    }

    void keep(const wlr_output_state *state)
    {
        if (!state || !(state->committed & WLR_OUTPUT_STATE_BUFFER) || !state->buffer)
        {
            return;
        }

        release();
        frame = wlr_buffer_lock(state->buffer);
        if ((state->committed & WLR_OUTPUT_STATE_WAIT_TIMELINE) && state->wait_timeline)
        {
            timeline = wlr_drm_syncobj_timeline_ref(state->wait_timeline);
            point    = state->wait_point;
        }
    }

    void draw(wlr_output_state *state)
    {
        if (!frame || !state || !(state->committed & WLR_OUTPUT_STATE_BUFFER) || !state->buffer)
        {
            return;
        }

        const int width = state->buffer->width, height = state->buffer->height;
        const bool turned = source->transform & WL_OUTPUT_TRANSFORM_90;
        const auto box    = picture_box({frame->width, frame->height}, turned, {width, height});
        if ((source->transform == WL_OUTPUT_TRANSFORM_NORMAL) && (box.width == width) && (box.height == height))
        {
            return; // the same shape: what Wayfire drew is right
        }

        auto *renderer = wf::get_core().renderer;
        auto *texture  = wlr_texture_from_buffer(renderer, frame);
        if (!texture)
        {
            return;
        }

        // The commit waits for this drawing too, when it waits for a point of a timeline at all.
        wlr_buffer_pass_options options{};
        const bool waits = (state->committed & WLR_OUTPUT_STATE_WAIT_TIMELINE) && state->wait_timeline;
        if (waits)
        {
            options.signal_timeline = state->wait_timeline;
            options.signal_point    = state->wait_point + 1;
        }

        auto *pass = wlr_renderer_begin_buffer_pass(renderer, state->buffer, &options);
        if (pass)
        {
            wlr_render_rect_options black{};
            black.box   = {0, 0, width, height};
            black.color = {0, 0, 0, 1};
            black.blend_mode = WLR_RENDER_BLEND_MODE_NONE;
            wlr_render_pass_add_rect(pass, &black);

            wlr_render_texture_options picture{};
            picture.texture     = texture;
            picture.dst_box     = {box.x, box.y, box.width, box.height};
            picture.transform   = wlr_output_transform_invert(source->transform);
            picture.filter_mode = WLR_SCALE_FILTER_BILINEAR;
            picture.blend_mode  = WLR_RENDER_BLEND_MODE_NONE;
            picture.wait_timeline = timeline;
            picture.wait_point    = point;
            wlr_render_pass_add_texture(pass, &picture);
            if (wlr_render_pass_submit(pass) && waits)
            {
                state->wait_point += 1;
            }
        }

        wlr_texture_destroy(texture);
    }

    wlr_buffer *frame = nullptr;
    wlr_drm_syncobj_timeline *timeline = nullptr;
    uint64_t point = 0;
    wf::wl_listener_wrapper on_source_commit, on_copy_precommit, on_source_destroy, on_copy_destroy;
};
}

struct mirror_shape_t::impl
{
    std::map<wlr_output*, std::unique_ptr<copy_t>> copies;
    wf::signal::connection_t<wf::output_layout_configuration_changed_signal> on_changed =
        [this] (wf::output_layout_configuration_changed_signal*) { refresh(); };

    void refresh()
    {
        std::map<wlr_output*, std::unique_ptr<copy_t>> next;
        for (auto& [output, state] : wf::get_core().output_layout->get_current_configuration())
        {
            if (state.source != wf::OUTPUT_IMAGE_SOURCE_MIRROR)
            {
                continue;
            }

            auto *source = wf::get_core().output_layout->find_output(state.mirror_from);
            if (!source)
            {
                continue;
            }

            auto existing = copies.find(output);
            if ((existing != copies.end()) && !existing->second->stopped &&
                (existing->second->source == source->handle))
            {
                next[output] = std::move(existing->second);
            } else
            {
                next[output] = std::make_unique<copy_t>(source->handle, output);
            }

            // A new frame now, not at the next change on the screen.
            source->render->damage_whole();
        }

        copies = std::move(next);
    }
};

mirror_shape_t::mirror_shape_t() : priv(std::make_unique<impl>())
{}

mirror_shape_t::~mirror_shape_t() = default;

void mirror_shape_t::init()
{
    wf::get_core().output_layout->connect(&priv->on_changed);
    priv->refresh();
}

void mirror_shape_t::fini()
{
    priv->on_changed.disconnect();
    priv->copies.clear();
}
}
