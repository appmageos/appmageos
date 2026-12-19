#include "mirror-manager.hpp"
#include "mirror-scale.hpp"
#include "../common/frame-renderer.hpp"

#include <wayfire/output-layout.hpp>
#include <wayfire/scene-operations.hpp>
#include <wayfire/seat.hpp>
#include <wayfire/signal-definitions.hpp>

#include <map>
#include <string>

namespace
{
inline bool json_is_number(const wf::json_reference_t& j)
{
    return j.is_double() || j.is_int64() || j.is_uint64() || j.is_int() || j.is_uint();
}

inline double json_number(const wf::json_reference_t& j)
{
    if (j.is_double())
    {
        return j.as_double();
    }

    if (j.is_int64())
    {
        return static_cast<double>(j.as_int64());
    }

    if (j.is_uint64())
    {
        return static_cast<double>(j.as_uint64());
    }

    return j.is_int() ? j.as_int() : 0.0;
}
}

namespace wf
{
namespace mirror
{
namespace
{
constexpr const char *MIRROR_SET    = "appmage/mirror-set";
constexpr const char *MIRROR_REMOVE = "appmage/mirror-remove";
constexpr const char *MIRROR_CLEAR  = "appmage/mirror-clear";

class mirror_node_t : public wf::scene::node_t
{
  public:
    /** @display: the output whose overlay layer shows the mirror (its rect is in that output's logical pixels). */
    mirror_node_t(std::unique_ptr<appmage::frame_renderer_t> renderer, wf::output_t *display, wf::geometry_t rect) :
        node_t(false), renderer(std::move(renderer)), display(display), rect(rect)
    {}

    /** A still picture (a workspace's desktop as it was last shown): no renderer, nothing to tick. */
    mirror_node_t(std::shared_ptr<wf::auxilliary_buffer_t> still, wf::output_t *output, wf::geometry_t rect) :
        node_t(false), still(std::move(still)), still_output(output), display(output), rect(rect)
    {
        have_content = true;
    }

    ~mirror_node_t() override
    {
        stop();
    }

    void start(int fps)
    {
        if (!renderer)
        {
            return;
        }

        renderer->on_dirty = [this] () { pending = true; };
        renderer->start_ticks(fps, [this] () { refresh(false); });
        refresh(true);
    }

    void stop()
    {
        if (renderer)
        {
            renderer->stop_ticks();
            renderer->on_dirty = nullptr;
        }
    }

    void set_rect(wf::geometry_t next)
    {
        if (next == rect)
        {
            return;
        }

        wf::scene::damage_node(shared_from_this(), rect);
        rect = next;
        refresh(true);
    }

    void set_opacity(float value)
    {
        opacity = std::clamp(value, 0.0f, 1.0f);
        wf::scene::damage_node(shared_from_this(), rect);
    }

    wayfire_view source_view() const
    {
        return renderer ? renderer->get_view() : nullptr;
    }

    wf::output_t *source_output() const
    {
        return renderer ? renderer->get_output() : still_output;
    }

    wf::output_t *display_output() const
    {
        return display;
    }

    wf::dimensions_t source_size()
    {
        if (!renderer)
        {
            auto size = shown().get_size();
            return {size.width, size.height};
        }

        auto box = renderer->bounding_box();
        return {box.width, box.height};
    }

    /**
     * Whether this mirror already shows what a new request asks for, so the request only moves it (before,
     * every overview placement recreated each workspace mirror, a full render per picture per move).
     */
    bool shows(wayfire_view view, wf::output_t *output, std::optional<wf::point_t> ws,
        appmage::workspace_content wanted, const std::shared_ptr<wf::auxilliary_buffer_t>& picture) const
    {
        if (view)
        {
            // Shown on another output now (the dock's preview on the other monitor): a new node in that layer.
            return renderer && (renderer->get_view() == view) && (display == output);
        }

        if (still)
        {
            return picture && (still == picture) && (still_output == output) && (still_workspace == ws);
        }

        return !picture && renderer && !renderer->get_view() && (renderer->get_output() == output) &&
               (renderer->get_workspace() == ws) && (renderer->get_content() == wanted);
    }

    std::optional<wf::point_t> still_workspace;

    wf::auxilliary_buffer_t& shown()
    {
        return still ? *still : buffer;
    }

    // Render at about the slot's own size (never above the source's), so a small
    // preview costs a small render.
    void refresh(bool force)
    {
        if (!renderer)
        {
            wf::scene::damage_node(shared_from_this(), rect);
            return;
        }

        if (!force && !pending)
        {
            return;
        }

        pending = false;
        auto box = renderer->bounding_box();
        if ((box.width <= 0) || (box.height <= 0))
        {
            return;
        }

        // One buffer pixel per pixel of the output showing the mirror, whatever the source's output scale.
        const auto inner = inner_rect();
        const float display_scale = (display && display->handle) ? display->handle->scale : renderer->output_scale();
        if (renderer->render(buffer, appmage::mirror_extra_scale(inner.width, inner.height, box.width, box.height,
            renderer->output_scale(), display_scale)))
        {
            have_content = true;
            wf::scene::damage_node(shared_from_this(), rect);
        }
    }

    // The slot minus the card padding: where the copy is fitted.
    wf::geometry_t inner_rect() const
    {
        const int p = std::clamp(padding, 0, static_cast<int>(std::min(rect.width, rect.height) / 3));
        return {rect.x + p, rect.y + p, rect.width - 2 * p, rect.height - 2 * p};
    }

    wf::geometry_t content_rect()
    {
        const auto rect = inner_rect();
        auto size = shown().get_size();
        if ((size.width <= 0) || (size.height <= 0))
        {
            return rect;
        }

        const double fit = std::min<double>(rect.width / static_cast<double>(size.width),
            rect.height / static_cast<double>(size.height));
        const int w = std::max(1, static_cast<int>(size.width * fit));
        const int h = std::max(1, static_cast<int>(size.height * fit));
        return {rect.x + (rect.width - w) / 2, rect.y + (rect.height - h) / 2, w, h};
    }

    // node_t
    void gen_render_instances(std::vector<wf::scene::render_instance_uptr>& instances,
        wf::scene::damage_callback push_damage, wf::output_t *shown_on) override
    {
        instances.push_back(std::make_unique<instance_t>(this, push_damage, shown_on));
    }

    wf::geometry_t get_bounding_box() override
    {
        return rect;
    }

    std::optional<wf::scene::input_node_t> find_node_at(const wf::pointf_t&) override
    {
        return {}; // clicks go to the shell surface underneath
    }

    std::string stringify() const override
    {
        return "appmage mirror " + std::to_string(rect.width) + "x" + std::to_string(rect.height);
    }

    wf::auxilliary_buffer_t buffer;
    bool have_content = false;
    /** A desktop picture: kept under the other mirrors, whose windows are drawn over it. */
    bool desktop = false;
    float opacity     = 1.0f;
    /** Optional card drawn behind the copy (alpha 0 = none), e.g. when the shell cannot draw one. */
    wf::color_t background{0, 0, 0, 0};
    int padding = 0;

  private:
    std::unique_ptr<appmage::frame_renderer_t> renderer;
    std::shared_ptr<wf::auxilliary_buffer_t> still;
    wf::output_t *still_output = nullptr;
    wf::output_t *display = nullptr;
    wf::geometry_t rect;
    bool pending = true;

    class instance_t : public wf::scene::simple_render_instance_t<mirror_node_t>
    {
      public:
        using simple_render_instance_t::simple_render_instance_t;

        void render(const wf::scene::render_instruction_t& data) override
        {
            if (!self->have_content || !self->shown().get_buffer())
            {
                return;
            }

            if (self->background.a > 0)
            {
                auto bg = self->background;
                bg.a *= self->opacity;
                data.pass->add_rect(bg, data.target, self->get_bounding_box(), data.damage);
            }

            auto texture = wf::texture_t::from_aux(self->shown());
            data.pass->add_texture(texture, data.target, self->content_rect(), data.damage, self->opacity);
        }
    };
};

struct mirror_entry_t
{
    std::shared_ptr<mirror_node_t> node;
    wf::ipc::client_interface_t *owner = nullptr;
};

std::map<std::string, mirror_entry_t> mirrors;
wf::ipc::method_repository_t *ipc_repo = nullptr;

/**
 * Each workspace's desktop (wallpaper and shell background) as it was when it was last left. The shell
 * background is one layer-shell web view that only ever shows the current workspace's widgets, so the picture of
 * another workspace's desktop is the one taken as the user left it, before the web view moves on.
 */
struct desktop_picture_t
{
    std::shared_ptr<wf::auxilliary_buffer_t> buffer;
    /** The output's logical size and scale when it was taken (desktop_picture_current). */
    int width = 0, height = 0;
    float scale = 1.0f;
};

std::map<std::pair<wf::output_t*, std::pair<int, int>>, desktop_picture_t> desktop_pictures;

float scale_of(wf::output_t *output)
{
    return (output && output->handle) ? output->handle->scale : 1.0f;
}
constexpr float DESKTOP_PICTURE_SCALE = 0.6f;

std::shared_ptr<wf::auxilliary_buffer_t> desktop_picture(wf::output_t *output, wf::point_t ws)
{
    auto it = desktop_pictures.find({output, {ws.x, ws.y}});
    if (it == desktop_pictures.end())
    {
        return nullptr;
    }

    const auto size = output->get_screen_size();
    if (!appmage::desktop_picture_current(it->second.width, it->second.height, it->second.scale, size.width,
        size.height, scale_of(output)))
    {
        desktop_pictures.erase(it);
        return nullptr;
    }

    return it->second.buffer;
}

void remove_entry(std::map<std::string, mirror_entry_t>::iterator it)
{
    auto node = it->second.node;
    node->stop();
    wf::scene::damage_node(node, node->get_bounding_box());
    if (node->parent())
    {
        wf::scene::remove_child(node);
    }

    mirrors.erase(it);
}

wf::output_t *find_output(const wf::json_t& request)
{
    if (request.has_member("output") && request["output"].is_string())
    {
        const auto name = request["output"].as_string();
        for (auto *output : wf::get_core().output_layout->get_outputs())
        {
            if (output->to_string() == name)
            {
                return output;
            }
        }

        return nullptr;
    }

    return wf::get_core().seat->get_active_output();
}

wayfire_view find_view(uint64_t id)
{
    for (auto& view : wf::get_core().get_all_views())
    {
        if ((view->get_id() == id) && view->is_mapped())
        {
            return view;
        }
    }

    return nullptr;
}

std::optional<wf::geometry_t> read_rect(const wf::json_t& request)
{
    if (!request.has_member("rect") || !request["rect"].is_object())
    {
        return {};
    }

    const auto& r = request["rect"];
    auto num = [&] (const char *key) -> int
    {
        return (r.has_member(key) && json_is_number(r[key])) ? static_cast<int>(json_number(r[key])) : 0;
    };
    wf::geometry_t rect{num("x"), num("y"), num("width"), num("height")};
    if ((rect.width < 1) || (rect.height < 1) || (rect.width > 8192) || (rect.height > 8192))
    {
        return {};
    }

    return rect;
}

/**
 * Mirrors are drawn above the shell surface that reserves their place; a desktop picture goes under the window
 * mirrors already there (the overview's spread windows lie on its current-desktop card), still above that surface.
 */
void add_under_window_mirrors(wf::scene::floating_inner_ptr layer, std::shared_ptr<mirror_node_t> node)
{
    auto children = layer->get_children();
    size_t at = 0;
    for (size_t i = 0; i < children.size(); i++)
    {
        auto *mirror = dynamic_cast<mirror_node_t*>(children[i].get());
        if (!mirror)
        {
            break;
        }

        if (!mirror->desktop)
        {
            at = i + 1;
        }
    }

    children.insert(children.begin() + static_cast<std::ptrdiff_t>(at), node);
    layer->set_children_list(children);
    wf::scene::update(layer, wf::scene::update_flag::CHILDREN_LIST);
}

wf::json_t mirror_set(const wf::json_t& request, wf::ipc::client_interface_t *client)
{
    if (!request.has_member("id") || !request["id"].is_string() || request["id"].as_string().empty())
    {
        return wf::ipc::json_error("id is required");
    }

    const auto id = request["id"].as_string();
    auto rect     = read_rect(request);
    if (!rect)
    {
        return wf::ipc::json_error("rect {x, y, width, height} with a positive size is required");
    }

    auto *output = find_output(request);
    if (!output)
    {
        return wf::ipc::json_error("output not found");
    }

    const int fps = request.has_member("fps") && json_is_number(request["fps"]) ?
        std::clamp(static_cast<int>(json_number(request["fps"])), 1, 60) : 15;
    const float opacity = request.has_member("opacity") && json_is_number(request["opacity"]) ?
        static_cast<float>(json_number(request["opacity"])) : 1.0f;

    wf::color_t background{0, 0, 0, 0};
    if (request.has_member("background") && request["background"].is_array() && (request["background"].size() == 4))
    {
        const auto& c = request["background"];
        double v[4];
        for (int i = 0; i < 4; i++)
        {
            v[i] = json_is_number(c[i]) ? std::clamp(json_number(c[i]), 0.0, 1.0) : 0.0;
        }

        background = wf::color_t{v[0], v[1], v[2], v[3]};
    }

    const int padding = request.has_member("padding") && json_is_number(request["padding"]) ?
        std::clamp(static_cast<int>(json_number(request["padding"])), 0, 64) : 0;
    // Workspace sources only: just the windows over transparency, for cards that draw their own desktop; or
    // just the desktop under them (live for the current workspace, else as it was last left).
    const bool windows_only = request.has_member("windowsOnly") && request["windowsOnly"].is_bool() &&
        request["windowsOnly"].as_bool();
    const bool desktop_only = request.has_member("desktop") && request["desktop"].is_bool() &&
        request["desktop"].as_bool();
    if (windows_only && desktop_only)
    {
        return wf::ipc::json_error("windowsOnly and desktop exclude each other");
    }

    // Decide the source; an existing mirror with the same source only moves/resizes.
    wayfire_view view;
    std::optional<wf::point_t> workspace;
    if (request.has_member("view") && json_is_number(request["view"]))
    {
        view = find_view(static_cast<uint64_t>(json_number(request["view"])));
        if (!view)
        {
            return wf::ipc::json_error("view not found or not mapped");
        }
    } else if (request.has_member("workspace") && request["workspace"].is_object())
    {
        const auto& ws = request["workspace"];
        if (!ws.has_member("x") || !ws.has_member("y"))
        {
            return wf::ipc::json_error("workspace needs x and y");
        }

        workspace = wf::point_t{static_cast<int>(json_number(ws["x"])), static_cast<int>(json_number(ws["y"]))};
        auto grid = output->wset()->get_workspace_grid_size();
        if ((workspace->x < 0) || (workspace->y < 0) || (workspace->x >= grid.width) ||
            (workspace->y >= grid.height))
        {
            return wf::ipc::json_error("workspace is outside the grid");
        }
    } else
    {
        return wf::ipc::json_error("view or workspace is required");
    }

    const auto content = windows_only ? appmage::workspace_content::windows :
        desktop_only ? appmage::workspace_content::desktop : appmage::workspace_content::all;
    // A desktop picture of a workspace that is not current is the one taken as it was left; of the current one,
    // live.
    std::shared_ptr<wf::auxilliary_buffer_t> picture;
    if (workspace && desktop_only && (*workspace != output->wset()->get_current_workspace()))
    {
        picture = desktop_picture(output, *workspace);
        if (!picture)
        {
            // A mirror already showing a picture that is now gone (the output's scale changed) goes with it.
            auto stale = mirrors.find(id);
            if (stale != mirrors.end())
            {
                remove_entry(stale);
            }

            return wf::ipc::json_error("no picture of that desktop yet");
        }
    }

    auto it = mirrors.find(id);
    if (it != mirrors.end())
    {
        auto& node = it->second.node;
        if (node->shows(view, output, workspace, content, picture))
        {
            node->background = background;
            node->padding    = padding;
            node->set_rect(*rect);
            node->set_opacity(opacity);
            wf::json_t ok;
            ok["result"] = "ok";
            ok["id"]     = id;
            return ok;
        }

        remove_entry(it);
    }

    std::shared_ptr<mirror_node_t> node;
    if (picture)
    {
        node = std::make_shared<mirror_node_t>(picture, output, *rect);
        node->still_workspace = workspace;
    } else
    {
        std::unique_ptr<appmage::frame_renderer_t> renderer = view ?
            std::make_unique<appmage::frame_renderer_t>(view) :
            std::make_unique<appmage::frame_renderer_t>(output, *workspace, content);
        node = std::make_shared<mirror_node_t>(std::move(renderer), output, *rect);
    }

    node->opacity = std::clamp(opacity, 0.0f, 1.0f);
    node->background = background;
    node->padding    = padding;
    node->desktop    = desktop_only;
    if (desktop_only)
    {
        add_under_window_mirrors(output->node_for_layer(wf::scene::layer::OVERLAY), node);
    } else
    {
        wf::scene::add_front(output->node_for_layer(wf::scene::layer::OVERLAY), node);
    }

    node->start(fps);
    mirrors[id] = mirror_entry_t{node, client};

    auto size = node->source_size();
    wf::json_t response;
    response["result"] = "ok";
    response["id"]     = id;
    response["sourceWidth"]  = size.width;
    response["sourceHeight"] = size.height;
    return response;
}

wf::signal::connection_t<wf::ipc::client_disconnected_signal> on_client_disconnected =
    [] (wf::ipc::client_disconnected_signal *ev)
{
    for (auto it = mirrors.begin(); it != mirrors.end();)
    {
        auto next = std::next(it);
        if (it->second.owner == ev->client)
        {
            remove_entry(it);
        }

        it = next;
    }
};

wf::signal::connection_t<wf::view_unmapped_signal> on_view_unmapped = [] (wf::view_unmapped_signal *ev)
{
    for (auto it = mirrors.begin(); it != mirrors.end();)
    {
        auto next = std::next(it);
        if (it->second.node->source_view() == ev->view)
        {
            remove_entry(it);
        }

        it = next;
    }
};

wf::signal::connection_t<wf::output_removed_signal> on_output_removed = [] (wf::output_removed_signal *ev)
{
    for (auto it = desktop_pictures.begin(); it != desktop_pictures.end();)
    {
        it = (it->first.first == ev->output) ? desktop_pictures.erase(it) : std::next(it);
    }

    for (auto it = mirrors.begin(); it != mirrors.end();)
    {
        auto next = std::next(it);
        if ((it->second.node->source_output() == ev->output) || (it->second.node->display_output() == ev->output))
        {
            remove_entry(it);
        }

        it = next;
    }
};
} // namespace

void mirror_manager_t::workspace_left(wf::output_t *output, wf::point_t workspace)
{
    if (!output || !output->handle)
    {
        return;
    }

    // Called from workspace_changed_signal: the shell background still shows the workspace being left.
    appmage::frame_renderer_t renderer(output, workspace, appmage::workspace_content::desktop);
    auto picture = std::make_shared<wf::auxilliary_buffer_t>();
    if (renderer.render(*picture, DESKTOP_PICTURE_SCALE))
    {
        const auto size = output->get_screen_size();
        desktop_pictures[{output, {workspace.x, workspace.y}}] =
            desktop_picture_t{picture, size.width, size.height, scale_of(output)};
    }
}

mirror_manager_t& mirror_manager_t::instance()
{
    static mirror_manager_t manager;
    return manager;
}

void mirror_manager_t::init(wf::ipc::method_repository_t *ipc)
{
    ipc_repo = ipc;
    ipc->connect(&on_client_disconnected);
    wf::get_core().connect(&on_view_unmapped);
    wf::get_core().output_layout->connect(&on_output_removed);
    ipc->register_method(MIRROR_SET, [] (wf::json_t request, wf::ipc::client_interface_t *client)
    {
        return mirror_set(request, client);
    });
    ipc->register_method(MIRROR_REMOVE, [] (wf::json_t request)
    {
        if (!request.has_member("id") || !request["id"].is_string())
        {
            return wf::ipc::json_error("id is required");
        }

        auto it = mirrors.find(request["id"].as_string());
        if (it != mirrors.end())
        {
            remove_entry(it);
        }

        wf::json_t ok;
        ok["result"] = "ok";
        return ok;
    });
    ipc->register_method(MIRROR_CLEAR, [] (wf::json_t, wf::ipc::client_interface_t *client)
    {
        for (auto it = mirrors.begin(); it != mirrors.end();)
        {
            auto next = std::next(it);
            if (it->second.owner == client)
            {
                remove_entry(it);
            }

            it = next;
        }

        wf::json_t ok;
        ok["result"] = "ok";
        return ok;
    });
}

void mirror_manager_t::fini()
{
    while (!mirrors.empty())
    {
        remove_entry(mirrors.begin());
    }

    desktop_pictures.clear();

    on_client_disconnected.disconnect();
    on_view_unmapped.disconnect();
    on_output_removed.disconnect();
    if (ipc_repo)
    {
        ipc_repo->unregister_method(MIRROR_SET);
        ipc_repo->unregister_method(MIRROR_REMOVE);
        ipc_repo->unregister_method(MIRROR_CLEAR);
        ipc_repo = nullptr;
    }
}
} // namespace mirror
} // namespace wf
