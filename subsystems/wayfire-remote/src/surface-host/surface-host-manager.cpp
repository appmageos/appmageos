#include "surface-host-manager.hpp"
#include "surface-claim-manager.hpp"
#include "surface-input-controller.hpp"
#include "surface-popup-controller.hpp"
#include "surface-view-controller.hpp"

#include <wayfire/core.hpp>
#include <wayfire/output.hpp>
#include <wayfire/output-layout.hpp>
#include <wayfire/workspace-set.hpp>

#include <sys/random.h>
#include <cstdio>

namespace wf
{
namespace surface_host
{

constexpr const char *CREATE_SLOT = "appmage/surface-host/create-slot";
constexpr const char *UPDATE_SLOT = "appmage/surface-host/update-slot";
constexpr const char *DESTROY_SLOT = "appmage/surface-host/destroy-slot";
constexpr const char *FOCUS_SLOT = "appmage/surface-host/focus-slot";
constexpr const char *LIST_SLOTS = "appmage/surface-host/list-slots";

surface_host_manager_t& surface_host_manager_t::instance()
{
    static surface_host_manager_t inst;
    return inst;
}

std::string surface_host_manager_t::generate_uuid()
{
    uint8_t bytes[16];
    if (getrandom(bytes, sizeof(bytes), 0) != sizeof(bytes))
    {
        FILE *f = fopen("/dev/urandom", "rb");
        if (f)
        {
            (void)!fread(bytes, 1, sizeof(bytes), f);
            fclose(f);
        }
    }
    bytes[6] = (bytes[6] & 0x0F) | 0x40; // Version 4
    bytes[8] = (bytes[8] & 0x3F) | 0x80; // Variant 1

    char buf[37];
    snprintf(buf, sizeof(buf),
        "%02x%02x%02x%02x-%02x%02x-%02x%02x-%02x%02x-%02x%02x%02x%02x%02x%02x",
        bytes[0], bytes[1], bytes[2], bytes[3],
        bytes[4], bytes[5],
        bytes[6], bytes[7],
        bytes[8], bytes[9],
        bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]);
    return std::string(buf);
}

wayfire_toplevel_view surface_host_manager_t::find_host_view(uint32_t host_view_id)
{
    if (host_view_id != 0)
    {
        for (auto view : wf::get_core().get_all_views())
        {
            if (view && view->get_id() == host_view_id)
            {
                return wf::toplevel_cast(view);
            }
        }
        return nullptr;
    }

    // Compatibility path for callers which cannot yet provide a native view
    // ID. App windows currently share com.appmage.shell.desktop, so title/app
    // identity must be checked before that generic native application ID.
    for (auto view : wf::get_core().get_all_views())
    {
        if (view && (view->get_title().find("org.appmage.Machines") != std::string::npos ||
                     view->get_title().find("Machines |") != std::string::npos))
        {
            auto tl = wf::toplevel_cast(view);
            if (tl) return tl;
        }
    }

    // Fall back to active view
    auto active = wf::get_core().seat->get_active_view();
    if (active)
    {
        auto tl = wf::toplevel_cast(active);
        if (tl) return tl;
    }

    for (auto view : wf::get_core().get_all_views())
    {
        auto tl = wf::toplevel_cast(view);
        if (tl) return tl;
    }
    return nullptr;
}

void surface_host_manager_t::sweep_expired_reservations()
{
    for (auto it = slots_by_token.begin(); it != slots_by_token.end();)
    {
        if (it->second->is_expired())
        {
            it = slots_by_token.erase(it);
        }
        else
        {
            ++it;
        }
    }
}

std::shared_ptr<surface_slot_t> surface_host_manager_t::find_and_claim_slot(const std::string& token, wayfire_view view)
{
    std::lock_guard<std::mutex> lock(mutex);
    sweep_expired_reservations();

    auto it = slots_by_token.find(token);
    if (it == slots_by_token.end())
    {
        return nullptr;
    }

    auto slot = it->second;
    slots_by_token.erase(it); // Single-use token invalidated immediately upon claim

    slot->token.clear();
    slot->state = slot_state_t::CLAIMED;
    (void)view;
    return slot;
}

std::shared_ptr<surface_slot_t> surface_host_manager_t::get_slot_by_id(const std::string& slot_id)
{
    std::lock_guard<std::mutex> lock(mutex);
    auto it = slots_by_id.find(slot_id);
    if (it != slots_by_id.end())
    {
        return it->second;
    }
    return nullptr;
}

std::shared_ptr<surface_slot_t> surface_host_manager_t::find_slot_by_bound_view(wayfire_view view)
{
    if (!view) return nullptr;
    std::lock_guard<std::mutex> lock(mutex);
    for (const auto& pair : slots_by_id)
    {
        if (pair.second->bound_view == view)
        {
            return pair.second;
        }
    }
    return nullptr;
}

std::shared_ptr<surface_slot_t> surface_host_manager_t::find_slot_at_point(wf::pointf_t point)
{
    std::lock_guard<std::mutex> lock(mutex);
    for (const auto& pair : slots_by_id)
    {
        const auto& slot = pair.second;
        if (!slot->visible || !slot->container_node) continue;
        // Walk every parent transform. node_t::to_global() converts only from
        // child coordinates into its immediate parent's coordinate system.
        wf::pointf_t origin = {0, 0};
        for (wf::scene::node_t *node = slot->container_node.get(); node; node = node->parent())
        {
            origin = node->to_global(origin);
        }
        double w = slot->local_geometry.width;
        double h = slot->local_geometry.height;
        if (point.x >= origin.x && point.x <= origin.x + w &&
            point.y >= origin.y && point.y <= origin.y + h)
        {
            return slot;
        }
    }
    return nullptr;
}

void surface_host_manager_t::init(wf::ipc::method_repository_t *ipc_repo)
{
    ipc = ipc_repo;
    surface_claim_manager_t::instance().init();
    surface_popup_controller_t::instance().init();
    surface_input_controller_t::instance().init();

    if (!ipc)
    {
        return;
    }

    ipc->register_method(CREATE_SLOT, [this] (const wf::json_t& req)
    {
        return create_slot(req);
    });
    ipc->register_method(UPDATE_SLOT, [this] (const wf::json_t& req)
    {
        return update_slot(req);
    });
    ipc->register_method(DESTROY_SLOT, [this] (const wf::json_t& req)
    {
        return destroy_slot(req);
    });
    ipc->register_method(FOCUS_SLOT, [this] (const wf::json_t& req)
    {
        return focus_slot(req);
    });
    ipc->register_method(LIST_SLOTS, [this] (const wf::json_t& req)
    {
        return list_slots(req);
    });
}

void surface_host_manager_t::fini()
{
    surface_claim_manager_t::instance().fini();
    surface_popup_controller_t::instance().fini();
    surface_input_controller_t::instance().fini();

    if (ipc)
    {
        ipc->unregister_method(CREATE_SLOT);
        ipc->unregister_method(UPDATE_SLOT);
        ipc->unregister_method(DESTROY_SLOT);
        ipc->unregister_method(FOCUS_SLOT);
        ipc->unregister_method(LIST_SLOTS);
        ipc = nullptr;
    }

    std::lock_guard<std::mutex> lock(mutex);
    for (auto& pair : slots_by_id)
    {
        auto slot = pair.second;
        surface_view_controller_t::instance().detach_view(slot);
        if (slot->container_node && slot->host_view)
        {
            wf::scene::remove_child(slot->container_node);
        }
    }
    slots_by_id.clear();
    slots_by_token.clear();
}

wf::json_t surface_host_manager_t::create_slot(const wf::json_t& request)
{
    std::string slot_id;
    if (request.has_member("slotId") && request["slotId"].is_string())
    {
        slot_id = request["slotId"].as_string();
    }
    else if (request.has_member("slot_id") && request["slot_id"].is_string())
    {
        slot_id = request["slot_id"].as_string();
    }
    else
    {
        slot_id = "slot-" + generate_uuid().substr(0, 8);
    }

    uint32_t host_view_id = 0;
    if (request.has_member("hostViewId"))
    {
        host_view_id = static_cast<uint32_t>(request["hostViewId"].as_int());
    }
    else if (request.has_member("host_view_id"))
    {
        host_view_id = static_cast<uint32_t>(request["host_view_id"].as_int());
    }

    int x = request.has_member("x") ? request["x"].as_int() : (request.has_member("initial_x") ? request["initial_x"].as_int() : 0);
    int y = request.has_member("y") ? request["y"].as_int() : (request.has_member("initial_y") ? request["initial_y"].as_int() : 0);
    int width = request.has_member("width") ? request["width"].as_int() : (request.has_member("initial_width") ? request["initial_width"].as_int() : 640);
    int height = request.has_member("height") ? request["height"].as_int() : (request.has_member("initial_height") ? request["initial_height"].as_int() : 480);
    bool visible = request.has_member("visible") ? request["visible"].as_bool() : true;

    auto host_view = find_host_view(host_view_id);
    if (!host_view)
    {
        return wf::ipc::json_error("host view not found");
    }

    std::lock_guard<std::mutex> lock(mutex);
    // Destroy existing slot with the same ID if re-allocated
    auto existing = slots_by_id.find(slot_id);
    if (existing != slots_by_id.end())
    {
        surface_view_controller_t::instance().detach_view(existing->second);
        if (existing->second->container_node)
        {
            wf::scene::remove_child(existing->second->container_node);
        }
        slots_by_id.erase(existing);
    }

    std::string token = generate_uuid();
    auto slot = std::make_shared<surface_slot_t>(slot_id, token, host_view->get_id());
    slot->host_view = host_view;
    slot->local_geometry = wf::geometry_t{(double)x, (double)y, (double)width, (double)height};
    slot->visible = visible;
    slot->state = slot_state_t::WAITING_CLAIM;

    // Create translation container node attached to host view's surface root scene node.
    // Attaching directly to get_surface_root_node() ensures the slot translates
    // synchronously with the host window during moves/drags at full display rate.
    slot->container_node = std::make_shared<wf::scene::translation_node_t>();
    slot->clip_node = std::make_shared<surface_clip_node_t>();
    slot->clip_node->set_size(width, height);
    wf::scene::add_front(host_view->get_surface_root_node(), slot->container_node);
    wf::scene::add_front(slot->container_node, slot->clip_node);
    slot->container_node->set_offset({(double)x, (double)y});

    slot->on_host_geometry_changed = [slot] (wf::view_geometry_changed_signal*)
    {
        if (!slot->host_view || (!slot->resize_with_host_x && !slot->resize_with_host_y))
        {
            return;
        }

        auto host_geometry = slot->host_view->get_geometry();
        auto geometry = slot->host_resize_anchor_geometry;
        if (slot->resize_with_host_x)
        {
            geometry.width = std::max(1.0,
                slot->host_resize_anchor_geometry.width +
                host_geometry.width - slot->host_resize_anchor_width);
        }
        if (slot->resize_with_host_y)
        {
            geometry.height = std::max(1.0,
                slot->host_resize_anchor_geometry.height +
                host_geometry.height - slot->host_resize_anchor_height);
        }
        surface_view_controller_t::instance().update_geometry(slot, geometry);
    };
    host_view->connect(&slot->on_host_geometry_changed);

    slots_by_id[slot_id] = slot;
    slots_by_token[token] = slot;

    wf::json_t response;
    response["status"] = "ok";
    response["slotId"] = slot_id;
    response["slot_id"] = slot_id;
    response["token"] = token;
    response["embed_token"] = token;
    response["expiresInMs"] = 15000;
    return response;
}

wf::json_t surface_host_manager_t::update_slot(const wf::json_t& request)
{
    if (!request.has_member("slotId") || !request["slotId"].is_string())
    {
        return wf::ipc::json_error("slotId is required");
    }

    std::string slot_id = request["slotId"].as_string();
    auto slot = get_slot_by_id(slot_id);
    if (!slot)
    {
        return wf::ipc::json_error("slot not found");
    }

    if (request.has_member("x") || request.has_member("y") ||
        request.has_member("width") || request.has_member("height"))
    {
        wf::geometry_t geom = slot->local_geometry;
        if (request.has_member("x")) geom.x = request["x"].as_int();
        if (request.has_member("y")) geom.y = request["y"].as_int();
        if (request.has_member("width")) geom.width = request["width"].as_int();
        if (request.has_member("height")) geom.height = request["height"].as_int();
        surface_view_controller_t::instance().update_geometry(slot, geom);
    }

    if (request.has_member("visible"))
    {
        bool visible = request["visible"].as_bool();
        surface_view_controller_t::instance().set_visibility(slot, visible);
    }

    if (request.has_member("resizeWithHostX"))
    {
        slot->resize_with_host_x = request["resizeWithHostX"].as_bool();
    }
    if (request.has_member("resizeWithHostY"))
    {
        slot->resize_with_host_y = request["resizeWithHostY"].as_bool();
    }
    if (request.has_member("resizeWithHostX") || request.has_member("resizeWithHostY") ||
        request.has_member("x") || request.has_member("y") ||
        request.has_member("width") || request.has_member("height"))
    {
        auto host_geometry = slot->host_view->get_geometry();
        slot->host_resize_anchor_geometry = slot->local_geometry;
        slot->host_resize_anchor_width = host_geometry.width;
        slot->host_resize_anchor_height = host_geometry.height;
    }

    if (request.has_member("focused"))
    {
        bool focused = request["focused"].as_bool();
        if (focused)
        {
            surface_input_controller_t::instance().focus_slot(slot);
        }
        else
        {
            surface_input_controller_t::instance().unfocus_slot(slot);
        }
    }

    wf::json_t response;
    response["status"] = "ok";
    return response;
}

wf::json_t surface_host_manager_t::destroy_slot(const wf::json_t& request)
{
    if (!request.has_member("slotId") || !request["slotId"].is_string())
    {
        return wf::ipc::json_error("slotId is required");
    }

    std::string slot_id = request["slotId"].as_string();
    std::lock_guard<std::mutex> lock(mutex);

    auto it = slots_by_id.find(slot_id);
    if (it == slots_by_id.end())
    {
        return wf::ipc::json_error("slot not found");
    }

    auto slot = it->second;
    surface_view_controller_t::instance().detach_view(slot);

    if (slot->container_node)
    {
        wf::scene::remove_child(slot->container_node);
    }

    if (!slot->token.empty())
    {
        slots_by_token.erase(slot->token);
    }

    slots_by_id.erase(it);

    wf::json_t response;
    response["status"] = "ok";
    return response;
}

wf::json_t surface_host_manager_t::focus_slot(const wf::json_t& request)
{
    if (!request.has_member("slotId") || !request["slotId"].is_string())
    {
        return wf::ipc::json_error("slotId is required");
    }

    std::string slot_id = request["slotId"].as_string();
    auto slot = get_slot_by_id(slot_id);
    if (!slot)
    {
        return wf::ipc::json_error("slot not found");
    }

    surface_input_controller_t::instance().focus_slot(slot);

    wf::json_t response;
    response["status"] = "ok";
    return response;
}

wf::json_t surface_host_manager_t::list_slots(const wf::json_t&)
{
    std::lock_guard<std::mutex> lock(mutex);
    wf::json_t response;
    response["status"] = "ok";
    response["count"] = static_cast<int64_t>(slots_by_id.size());

    wf::json_t slots_array = wf::json_t::array();
    for (const auto& pair : slots_by_id)
    {
        const auto& s = pair.second;
        wf::json_t item;
        item["slotId"] = s->slot_id;
        item["hostViewId"] = static_cast<int64_t>(s->host_view_id);
        item["boundViewId"] = s->bound_view ? static_cast<int64_t>(s->bound_view->get_id()) : 0;
        item["x"] = s->local_geometry.x;
        item["y"] = s->local_geometry.y;
        item["width"] = s->local_geometry.width;
        item["height"] = s->local_geometry.height;
        item["visible"] = s->visible;
        item["focused"] = s->focused;
        item["state"] = static_cast<int64_t>(s->state);

        if (s->container_node)
        {
            wf::pointf_t cg = {0, 0};
            for (wf::scene::node_t *node = s->container_node.get(); node; node = node->parent())
            {
                cg = node->to_global(cg);
            }
            item["container_global_x"] = cg.x;
            item["container_global_y"] = cg.y;
            item["container_parent"] = s->container_node->parent() ? s->container_node->parent()->stringify() : "none";
        }
        if (s->host_view)
        {
            auto hg = s->host_view->get_geometry();
            item["host_geom_x"] = hg.x;
            item["host_geom_y"] = hg.y;
            item["host_geom_w"] = hg.width;
            item["host_geom_h"] = hg.height;
            auto srg = s->host_view->get_surface_root_node()->to_global({0, 0});
            item["host_sroot_global_x"] = srg.x;
            item["host_sroot_global_y"] = srg.y;
            auto hrg = s->host_view->get_root_node()->to_global({0, 0});
            item["host_root_global_x"] = hrg.x;
            item["host_root_global_y"] = hrg.y;
        }
        if (s->bound_view)
        {
            auto bg = s->bound_view->get_bounding_box();
            item["bound_geom_x"] = bg.x;
            item["bound_geom_y"] = bg.y;
            auto brg = s->bound_view->get_root_node()->to_global({0, 0});
            item["bound_root_global_x"] = brg.x;
            item["bound_root_global_y"] = brg.y;
            item["bound_parent"] = s->bound_view->get_root_node()->parent() ? s->bound_view->get_root_node()->parent()->stringify() : "none";
        }
        slots_array.append(item);
    }
    response["slots"] = slots_array;
    return response;
}

} // namespace surface_host
} // namespace wf
