/*
 * appmage-a11y: screen magnifier and colour filters for the whole output.
 *
 * Settings > Accessibility (system-ui-server helpers/os-config/Accessibility.js) drives it over
 * Wayfire IPC: "appmage-a11y/set" {zoom?: 1..20, filter?: name, follow?: "pointer"|"focus",
 * mode?: "full"|"lens", lensSize?: px, center?: {x, y}} and "appmage-a11y/get-state".
 * The person can also zoom with Super+Alt+= / Super+Alt+- / Super+Alt+0 and Super+Alt+scroll.
 *
 * Built on the same post-processing hooks as Wayfire's own invert and zoom plugins (0.11.0):
 * the filter is a colour matrix in one shader pass, the magnifier blits the area around the
 * pointer over the whole output. When both are on, Wayfire chains the two hooks.
 *
 * What the magnifier looks at ("follow"):
 * - pointer: the area around the pointer; the pointer's spot stays under the pointer.
 * - focus: also the window that gets keyboard focus (Alt+Tab, a new window, the Assistant
 *   opening an app) is centred, and a point sent as {center: {x, y}} in global layout
 *   coordinates (the text caret, sent by the shell) is centred. Either is used until the
 *   pointer next moves; then the magnifier follows the pointer again. A focus change made by
 *   clicking (the pointer is over the newly focused window) does not move the view.
 *
 * How it shows it ("mode"):
 * - full: the zoomed area fills the whole output.
 * - lens: the screen stays as it is and a square lens of lensSize logical pixels, centred on
 *   the point followed, shows the zoomed area inside a border.
 *
 * No option metadata is needed: the plugin reads no wayfire.ini options (an option without
 * metadata would be untyped and fail at load), so a missing or old metadata file can never
 * stop the compositor from starting.
 */
#include <wayfire/per-output-plugin.hpp>
#include <wayfire/output.hpp>
#include <wayfire/opengl.hpp>
#include <wayfire/render.hpp>
#include <wayfire/render-manager.hpp>
#include <wayfire/config/option.hpp>
#include <wayfire/config/option-wrapper.hpp>
#include <wayfire/config/types.hpp>
#include <wayfire/plugins/common/shared-core-data.hpp>
#include <wayfire/plugins/ipc/ipc-method-repository.hpp>
#include <wayfire/util/duration.hpp>
#include <wayfire/seat.hpp>
#include <wayfire/core.hpp>
#include <wayfire/view.hpp>
#include <wayfire/toplevel-view.hpp>

extern "C"
{
#include <wlr/render/pass.h>
#include <wlr/render/wlr_renderer.h>
}

#include <algorithm>
#include <array>
#include <cmath>
#include <map>
#include <optional>
#include <string>
#include <utility>

namespace
{
const char *SET_METHOD   = "appmage-a11y/set";
const char *STATE_METHOD = "appmage-a11y/get-state";

using matrix_t = std::array<float, 9>;
struct filter_t
{
    matrix_t m;
    std::array<float, 3> offset;
};

matrix_t multiply(const matrix_t& a, const matrix_t& b)
{
    matrix_t r{};
    for (int i = 0; i < 3; i++)
    {
        for (int j = 0; j < 3; j++)
        {
            r[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j];
        }
    }

    return r;
}

/* Daltonize: shift the colour error the person cannot see into channels they can.
 * corrected = I + E (I - S), with S the Machado et al. (2009) severity-1.0 simulation. */
matrix_t correction(const matrix_t& simulate, const matrix_t& shift)
{
    matrix_t diff{};
    for (int i = 0; i < 9; i++)
    {
        diff[i] = ((i % 4) == 0 ? 1.0f : 0.0f) - simulate[i];
    }

    matrix_t r = multiply(shift, diff);
    for (int i = 0; i < 9; i += 4)
    {
        r[i] += 1.0f;
    }

    return r;
}

const std::map<std::string, filter_t>& filters()
{
    static const matrix_t identity{1, 0, 0, 0, 1, 0, 0, 0, 1};
    static const matrix_t grey{0.2126f, 0.7152f, 0.0722f, 0.2126f, 0.7152f, 0.0722f, 0.2126f, 0.7152f,
        0.0722f};
    static const matrix_t protan{0.152286f, 1.052583f, -0.204868f, 0.114503f, 0.786281f, 0.099216f,
        -0.003882f, -0.048116f, 1.051998f};
    static const matrix_t deutan{0.367322f, 0.860646f, -0.227968f, 0.280085f, 0.672501f, 0.047413f,
        -0.011820f, 0.042940f, 0.968881f};
    static const matrix_t tritan{1.255528f, -0.076749f, -0.178779f, -0.078411f, 0.930809f, 0.147602f,
        0.004733f, 0.691367f, 0.303900f};
    static const matrix_t red_green_shift{0, 0, 0, 0.7f, 1, 0, 0.7f, 0, 1};
    static const matrix_t blue_yellow_shift{1, 0, 0.7f, 0, 1, 0.7f, 0, 0, 0};

    static const std::map<std::string, filter_t> all = [&]
    {
        std::map<std::string, filter_t> f;
        matrix_t negate{-1, 0, 0, 0, -1, 0, 0, 0, -1};
        matrix_t grey_negate = grey;
        for (auto& v : grey_negate)
        {
            v = -v;
        }

        f["invert"]     = {negate, {1, 1, 1}};
        f["grayscale"]  = {grey, {0, 0, 0}};
        f["grayscale-inverted"] = {grey_negate, {1, 1, 1}};
        f["protanopia"] = {correction(protan, red_green_shift), {0, 0, 0}};
        f["deuteranopia"] = {correction(deutan, red_green_shift), {0, 0, 0}};
        f["tritanopia"] = {correction(tritan, blue_yellow_shift), {0, 0, 0}};
        (void)identity;
        return f;
    }();
    return all;
}

const char *vertex_shader = R"(
#version 100
attribute highp vec2 position;
attribute highp vec2 uvPosition;
varying highp vec2 uvpos;
void main() {
    gl_Position = vec4(position.xy, 0.0, 1.0);
    uvpos = uvPosition;
}
)";

const char *fragment_shader = R"(
#version 100
varying highp vec2 uvpos;
uniform sampler2D smp;
uniform highp mat3 colorMatrix;
uniform highp vec3 colorOffset;
void main()
{
    highp vec4 tex = texture2D(smp, uvpos);
    gl_FragColor = vec4(clamp(colorMatrix * tex.rgb + colorOffset, 0.0, 1.0), 1.0);
}
)";

/* State shared by every output: one magnifier level and one filter for the whole desktop. */
struct a11y_state_t
{
    double zoom = 1.0;
    std::string filter = "none";
    std::string follow = "pointer";
    std::string mode   = "full";
    double lens_size   = 400;
    /* focus mode: the point to centre (global layout coordinates) until the pointer moves away
     * from where it was when the point was set. */
    bool has_center = false;
    wf::pointf_t center{0, 0};
    wf::pointf_t pointer_at_center{0, 0};
};

constexpr double LENS_MIN = 100;
constexpr double LENS_MAX = 2000;
constexpr double LENS_BORDER = 3;

a11y_state_t& state()
{
    static a11y_state_t s;
    return s;
}

class appmage_a11y_output_t : public wf::per_output_plugin_instance_t
{
    OpenGL::program_t program;
    bool program_ready = false;
    bool filter_hooked = false;
    bool zoom_hooked   = false;
    wf::animation::simple_animation_t progression{wf::create_option<int>(200)};

    wf::plugin_activation_data_t grab_interface = {
        .name = "appmage-a11y",
        .capabilities = 0,
    };

    std::shared_ptr<wf::config::option_t<wf::activatorbinding_t>> zoom_in_key, zoom_out_key, zoom_reset_key;
    std::shared_ptr<wf::config::option_t<wf::keybinding_t>> zoom_axis_key;

    static std::shared_ptr<wf::config::option_t<wf::activatorbinding_t>> activator(const std::string& name,
        const std::string& value)
    {
        auto parsed = wf::option_type::from_string<wf::activatorbinding_t>(value);
        return std::make_shared<wf::config::option_t<wf::activatorbinding_t>>(name,
            parsed.value_or(wf::activatorbinding_t{}));
    }

  public:
    void init() override
    {
        progression.set(state().zoom, state().zoom);
        if (wf::get_core().is_gles2())
        {
            wf::gles::run_in_context([&]
            {
                program.set_simple(OpenGL::compile_program(vertex_shader, fragment_shader));
            });
            program_ready = true;
        } else
        {
            LOGE("appmage-a11y: colour filters need the GLES2 renderer");
        }

        zoom_in_key    = activator("appmage-a11y/zoom_in", "<super> <alt> KEY_EQUAL");
        zoom_out_key   = activator("appmage-a11y/zoom_out", "<super> <alt> KEY_MINUS");
        zoom_reset_key = activator("appmage-a11y/zoom_reset", "<super> <alt> KEY_0");
        auto axis = wf::option_type::from_string<wf::keybinding_t>("<super> <alt>");
        zoom_axis_key = std::make_shared<wf::config::option_t<wf::keybinding_t>>("appmage-a11y/zoom_axis",
            axis.value_or(wf::keybinding_t{0, 0}));
        output->add_activator(zoom_in_key, &zoom_in);
        output->add_activator(zoom_out_key, &zoom_out);
        output->add_activator(zoom_reset_key, &zoom_reset);
        output->add_axis(zoom_axis_key, &zoom_axis);
        apply();
    }

    /* Bring this output in line with the shared state. */
    void apply()
    {
        const bool want_filter = program_ready && filters().count(state().filter);
        if (want_filter && !filter_hooked)
        {
            output->render->add_post(&filter_hook);
            filter_hooked = true;
        } else if (!want_filter && filter_hooked)
        {
            output->render->rem_post(&filter_hook);
            filter_hooked = false;
        }

        if (std::abs(progression.end - state().zoom) > 0.001)
        {
            progression.animate(state().zoom);
        }

        if ((state().zoom > 1.001 || progression.running()) && !zoom_hooked)
        {
            output->render->add_post(&zoom_hook);
            output->render->set_redraw_always();
            zoom_hooked = true;
        }

        output->render->damage_whole();
    }

    static void set_zoom_everywhere(double zoom);

    wf::activator_callback zoom_in = [=] (auto)
    {
        set_zoom_everywhere(std::max(1.5, state().zoom * 1.25));
        return true;
    };
    wf::activator_callback zoom_out = [=] (auto)
    {
        set_zoom_everywhere(state().zoom / 1.25 < 1.2 ? 1.0 : state().zoom / 1.25);
        return true;
    };
    wf::activator_callback zoom_reset = [=] (auto)
    {
        set_zoom_everywhere(1.0);
        return true;
    };
    wf::axis_callback zoom_axis = [=] (wlr_pointer_axis_event *ev)
    {
        // The magnifier works on the lock screen too, where every other plugin is held back.
        if (!output->can_activate_plugin(&grab_interface, wf::PLUGIN_ACTIVATION_IGNORE_INHIBIT) ||
            (ev->orientation != WL_POINTER_AXIS_VERTICAL_SCROLL))
        {
            return false;
        }

        set_zoom_everywhere(state().zoom - state().zoom * ev->delta * 0.01);
        return true;
    };

    wf::post_hook_t filter_hook = [=] (wf::auxilliary_buffer_t& source,
                                       const wf::render_buffer_t& destination)
    {
        auto it = filters().find(state().filter);
        if (it == filters().end())
        {
            destination.blit(source, {0, 0, (double)destination.get_size().width,
                (double)destination.get_size().height}, {0, 0, (double)destination.get_size().width,
                    (double)destination.get_size().height});
            return;
        }

        static const float vertexData[] = {-1.0f, -1.0f, 1.0f, -1.0f, 1.0f, 1.0f, -1.0f, 1.0f};
        static const float coordData[]  = {0.0f, 0.0f, 1.0f, 0.0f, 1.0f, 1.0f, 0.0f, 1.0f};
        const auto& f = it->second;
        // GLSL mat3 is column-major; our matrices are row-major.
        float column_major[9];
        for (int r = 0; r < 3; r++)
        {
            for (int c = 0; c < 3; c++)
            {
                column_major[c * 3 + r] = f.m[r * 3 + c];
            }
        }

        wf::gles::run_in_context([&]
        {
            wf::gles::bind_render_buffer(destination);
            program.use(wf::TEXTURE_TYPE_RGBA);
            GL_CALL(glActiveTexture(GL_TEXTURE0));
            GL_CALL(glBindTexture(GL_TEXTURE_2D, wf::gles_texture_t::from_aux(source).tex_id));
            program.attrib_pointer("position", 2, 0, vertexData);
            program.attrib_pointer("uvPosition", 2, 0, coordData);
            GL_CALL(glUniformMatrix3fv(glGetUniformLocation(program.get_program_id(wf::TEXTURE_TYPE_RGBA),
                "colorMatrix"), 1, GL_FALSE, column_major));
            program.uniform3f("colorOffset", f.offset[0], f.offset[1], f.offset[2]);
            GL_CALL(glDisable(GL_BLEND));
            GL_CALL(glDrawArrays(GL_TRIANGLE_FAN, 0, 4));
            GL_CALL(glEnable(GL_BLEND));
            GL_CALL(glBindTexture(GL_TEXTURE_2D, 0));
            program.deactivate();
        });
    };

    /* The point the magnifier looks at on this output, in output-local logical coordinates, and
     * whether it is a centred point (focus/caret) rather than the pointer. */
    std::pair<wf::pointf_t, bool> followed_point()
    {
        auto& st = state();
        if (st.has_center)
        {
            auto gc = wf::get_core().get_cursor_position();
            if ((std::abs(gc.x - st.pointer_at_center.x) > 0.5) ||
                (std::abs(gc.y - st.pointer_at_center.y) > 0.5))
            {
                st.has_center = false; // the pointer moved: follow it again
            }
        }

        if (st.has_center && (st.follow == "focus"))
        {
            auto lg = output->get_layout_geometry();
            wf::pointf_t p{st.center.x - lg.x, st.center.y - lg.y};
            if ((p.x >= 0) && (p.y >= 0) && (p.x < lg.width) && (p.y < lg.height))
            {
                return {p, true};
            }
        }

        auto oc = output->get_cursor_position();
        double x, y;
        wlr_box b = wf::to_integer_box(output->get_relative_geometry());
        wlr_box_closest_point(&b, oc.x, oc.y, &x, &y);
        return {{x, y}, false};
    }

    wf::post_hook_t zoom_hook = [=] (wf::auxilliary_buffer_t& source,
                                     const wf::render_buffer_t& destination)
    {
        auto w = destination.get_size().width;
        auto h = destination.get_size().height;
        if ((w <= 0) || (h <= 0))
        {
            return;
        }

        const auto& fb = output->render->get_target_framebuffer();
        auto [point, centred] = followed_point();
        const float factor = std::max(1.0f, (float)(double)progression);
        if (state().mode == "lens")
        {
            draw_lens(source, destination, fb, point, factor);
        } else
        {
            wf::geometry_t box = fb.framebuffer_geometry_from_geometry_box({point.x, point.y, 1, 1});
            const float tw = w / factor;
            const float th = h / factor;
            float x1, y1;
            if (centred)
            {
                /* Put the followed point in the middle of the output. */
                x1 = std::clamp(float(box.x - tw / 2), 0.0f, std::max(0.0f, w - tw));
                y1 = std::clamp(float(box.y - th / 2), 0.0f, std::max(0.0f, h - th));
            } else
            {
                /* Same mapping as Wayfire's zoom plugin: the pointer's spot stays under the pointer. */
                const float scale = (factor - 1) / factor;
                x1 = std::clamp(float(box.x * scale), 0.0f, w - 1.0f);
                y1 = std::clamp(float(box.y * scale), 0.0f, h - 1.0f);
            }

            destination.blit(source, {x1, y1, std::clamp(tw, 0.0f, w - x1), std::clamp(th, 0.0f, h - y1)},
                {0.0, 0.0, (double)w, (double)h}, WLR_SCALE_FILTER_BILINEAR);
        }

        if (!progression.running() && ((double)progression - 1 <= 0.01))
        {
            output->render->set_redraw_always(false);
            output->render->rem_post(&zoom_hook);
            zoom_hooked = false;
        }
    };

    /* The screen unchanged, then a bordered square of lens_size around @point showing the area
     * lens_size / factor around it. */
    void draw_lens(wf::auxilliary_buffer_t& source, const wf::render_buffer_t& destination,
        const wf::render_target_t& fb, wf::pointf_t point, float factor)
    {
        auto w = destination.get_size().width;
        auto h = destination.get_size().height;
        destination.blit(source, {0, 0, (double)w, (double)h}, {0, 0, (double)w, (double)h});
        auto rel = output->get_relative_geometry();
        auto inside = [&] (double size, double centre, double limit)
        {
            size = std::min(size, limit);
            return std::clamp(centre - size / 2, 0.0, limit - size);
        };
        const double side = std::min({state().lens_size, rel.width, rel.height});
        const double src_side = side / factor;
        wf::geometry_t lens = {inside(side, point.x, rel.width), inside(side, point.y, rel.height), side, side};
        wf::geometry_t area = {inside(src_side, point.x, rel.width), inside(src_side, point.y, rel.height),
            src_side, src_side};
        wlr_box outer = fb.framebuffer_box_from_geometry_box({lens.x - LENS_BORDER, lens.y - LENS_BORDER,
            lens.width + 2 * LENS_BORDER, lens.height + 2 * LENS_BORDER});
        if (auto pass = wlr_renderer_begin_buffer_pass(wf::get_core().renderer, destination.get_buffer(),
            nullptr))
        {
            wlr_render_rect_options rect{};
            rect.box   = outer;
            rect.color = {1.0f, 0.78f, 0.0f, 1.0f}; // amber: visible on light and dark screens
            rect.blend_mode = WLR_RENDER_BLEND_MODE_NONE;
            wlr_render_pass_add_rect(pass, &rect);
            wlr_render_pass_submit(pass);
        }

        destination.blit(source, fb.framebuffer_geometry_from_geometry_box(area),
            fb.framebuffer_geometry_from_geometry_box(lens), WLR_SCALE_FILTER_BILINEAR);
    }

    void fini() override
    {
        if (filter_hooked)
        {
            output->render->rem_post(&filter_hook);
        }

        if (zoom_hooked)
        {
            output->render->set_redraw_always(false);
            output->render->rem_post(&zoom_hook);
        }

        output->rem_binding(&zoom_in);
        output->rem_binding(&zoom_out);
        output->rem_binding(&zoom_reset);
        output->rem_binding(&zoom_axis);
        if (program_ready)
        {
            wf::gles::run_in_context_if_gles([&] { program.free_resources(); });
        }
    }
};

std::map<wf::output_t*, appmage_a11y_output_t*>& live_outputs()
{
    static std::map<wf::output_t*, appmage_a11y_output_t*> all;
    return all;
}

void appmage_a11y_output_t::set_zoom_everywhere(double zoom)
{
    state().zoom = std::clamp(std::isfinite(zoom) ? zoom : 1.0, 1.0, 20.0);
    for (auto& [_, inst] : live_outputs())
    {
        inst->apply();
    }
}

std::optional<double> json_number(const wf::json_t& value)
{
    if (value.is_double())
    {
        return value.as_double();
    }

    if (value.is_int64())
    {
        return (double)value.as_int64();
    }

    return std::nullopt;
}

/* Centre the magnifier on @point (global layout coordinates) until the pointer moves. */
void centre_on(wf::pointf_t point)
{
    state().has_center = true;
    state().center     = point;
    state().pointer_at_center = wf::get_core().get_cursor_position();
}

class appmage_a11y_plugin_t : public wf::plugin_interface_t,
    public wf::per_output_tracker_mixin_t<appmage_a11y_output_t>
{
    wf::shared_data::ref_ptr_t<wf::ipc::method_repository_t> ipc;

    /* follow: focus. A window that gets keyboard focus while the pointer is elsewhere (Alt+Tab, a
     * new window, the Assistant) is centred; a click focus leaves the view where it is. */
    wf::signal::connection_t<wf::keyboard_focus_changed_signal> on_focus =
        [] (wf::keyboard_focus_changed_signal *ev)
    {
        if (state().follow != "focus")
        {
            return;
        }

        auto toplevel = wf::toplevel_cast(wf::node_to_view(ev->new_focus));
        if (!toplevel || !toplevel->is_mapped() || !toplevel->get_output())
        {
            return;
        }

        auto g  = toplevel->get_geometry(); // output-local
        auto lg = toplevel->get_output()->get_layout_geometry();
        auto gc = wf::get_core().get_cursor_position();
        if ((gc.x >= lg.x + g.x) && (gc.x < lg.x + g.x + g.width) &&
            (gc.y >= lg.y + g.y) && (gc.y < lg.y + g.y + g.height))
        {
            return; // focused by clicking it: the pointer is already there
        }

        centre_on({lg.x + g.x + g.width / 2.0, lg.y + g.y + g.height / 2.0});
        for (auto& [_, inst] : live_outputs())
        {
            inst->apply();
        }
    };

    wf::json_t describe()
    {
        wf::json_t response;
        response["result"] = "ok";
        response["zoom"]   = state().zoom;
        response["filter"] = state().filter;
        response["follow"] = state().follow;
        response["mode"]   = state().mode;
        response["lensSize"] = state().lens_size;
        if (state().has_center && (state().follow == "focus"))
        {
            wf::json_t center;
            center["x"] = state().center.x;
            center["y"] = state().center.y;
            response["center"] = center;
        } else
        {
            response["center"] = wf::json_t::null();
        }

        auto names = wf::json_t::array();
        names.append("none");
        for (auto& [name, _] : filters())
        {
            names.append(name);
        }

        response["filters"] = names;
        response["outputs"] = (int64_t)live_outputs().size();
        return response;
    }

  public:
    void init() override
    {
        init_output_tracking();
        wf::get_core().connect(&on_focus);
        ipc->register_method(SET_METHOD, [this] (wf::json_t data)
        {
            /* Check everything first, so a bad request changes nothing. */
            if (data.has_member("follow") && (!data["follow"].is_string() ||
                ((data["follow"].as_string() != "pointer") && (data["follow"].as_string() != "focus"))))
            {
                return wf::ipc::json_error("follow must be \"pointer\" or \"focus\"");
            }

            if (data.has_member("mode") && (!data["mode"].is_string() ||
                ((data["mode"].as_string() != "full") && (data["mode"].as_string() != "lens"))))
            {
                return wf::ipc::json_error("mode must be \"full\" or \"lens\"");
            }

            std::optional<double> lens_size;
            if (data.has_member("lensSize"))
            {
                lens_size = json_number(data["lensSize"]);
                if (!lens_size || !std::isfinite(*lens_size))
                {
                    return wf::ipc::json_error("lensSize must be a number");
                }
            }

            std::optional<wf::pointf_t> center;
            if (data.has_member("center") && !data["center"].is_null())
            {
                const auto& c = data["center"];
                auto x = c.is_object() && c.has_member("x") ? json_number(c["x"]) : std::nullopt;
                auto y = c.is_object() && c.has_member("y") ? json_number(c["y"]) : std::nullopt;
                if (!x || !y || !std::isfinite(*x) || !std::isfinite(*y))
                {
                    return wf::ipc::json_error("center must be {x, y} numbers");
                }

                center = wf::pointf_t{*x, *y};
            }

            if (data.has_member("filter"))
            {
                if (!data["filter"].is_string())
                {
                    return wf::ipc::json_error("filter must be a string");
                }

                std::string name = data["filter"].as_string();
                if ((name != "none") && !filters().count(name))
                {
                    return wf::ipc::json_error("unknown filter: " + name);
                }

                state().filter = name;
            }

            if (data.has_member("zoom"))
            {
                double zoom;
                if (data["zoom"].is_double())
                {
                    zoom = data["zoom"].as_double();
                } else if (data["zoom"].is_int64())
                {
                    zoom = (double)data["zoom"].as_int64();
                } else
                {
                    return wf::ipc::json_error("zoom must be a number");
                }

                state().zoom = std::clamp(std::isfinite(zoom) ? zoom : 1.0, 1.0, 20.0);
            }

            if (data.has_member("follow"))
            {
                state().follow = data["follow"].as_string();
                if (state().follow != "focus")
                {
                    state().has_center = false;
                }
            }

            if (data.has_member("mode"))
            {
                state().mode = data["mode"].as_string();
            }

            if (lens_size)
            {
                state().lens_size = std::clamp(*lens_size, LENS_MIN, LENS_MAX);
            }

            /* The caret (or any point) to centre; only followed in focus mode. */
            if (center && (state().follow == "focus"))
            {
                centre_on(*center);
            }

            for (auto& [_, inst] : live_outputs())
            {
                inst->apply();
            }

            return describe();
        });
        ipc->register_method(STATE_METHOD, [this] (wf::json_t) { return describe(); });
    }

    void fini() override
    {
        on_focus.disconnect();
        ipc->unregister_method(SET_METHOD);
        ipc->unregister_method(STATE_METHOD);
        live_outputs().clear();
        fini_output_tracking();
    }

  protected:
    void handle_new_output(wf::output_t *output) override
    {
        wf::per_output_tracker_mixin_t<appmage_a11y_output_t>::handle_new_output(output);
        live_outputs()[output] = output_instance[output].get();
    }

    void handle_output_removed(wf::output_t *output) override
    {
        live_outputs().erase(output);
        wf::per_output_tracker_mixin_t<appmage_a11y_output_t>::handle_output_removed(output);
    }
};
} // namespace

DECLARE_WAYFIRE_PLUGIN(appmage_a11y_plugin_t)
