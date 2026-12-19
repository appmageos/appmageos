#pragma once

#include "surface-slot.hpp"
#include <wayfire/plugins/common/shared-core-data.hpp>
#include <wayfire/plugins/ipc/ipc-method-repository.hpp>

#include <map>
#include <memory>
#include <mutex>
#include <string>

namespace wf
{
namespace surface_host
{

class surface_host_manager_t
{
  public:
    static surface_host_manager_t& instance();

    void init(wf::ipc::method_repository_t *ipc_repo);
    void fini();

    std::shared_ptr<surface_slot_t> find_and_claim_slot(const std::string& token, wayfire_view view);
    std::shared_ptr<surface_slot_t> get_slot_by_id(const std::string& slot_id);
    std::shared_ptr<surface_slot_t> find_slot_by_bound_view(wayfire_view view);
    std::shared_ptr<surface_slot_t> find_slot_at_point(wf::pointf_t point);

    // IPC Endpoint Handlers
    wf::json_t create_slot(const wf::json_t& request);
    wf::json_t update_slot(const wf::json_t& request);
    wf::json_t destroy_slot(const wf::json_t& request);
    wf::json_t focus_slot(const wf::json_t& request);
    wf::json_t list_slots(const wf::json_t& request);

  private:
    surface_host_manager_t() = default;

    std::mutex mutex;
    wf::ipc::method_repository_t *ipc = nullptr;
    std::map<std::string, std::shared_ptr<surface_slot_t>> slots_by_id;
    std::map<std::string, std::shared_ptr<surface_slot_t>> slots_by_token;

    std::string generate_uuid();
    wayfire_toplevel_view find_host_view(uint32_t host_view_id);
    void sweep_expired_reservations();
};

} // namespace surface_host
} // namespace wf
