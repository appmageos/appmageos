#pragma once

#include <wayfire/per-output-plugin.hpp>

namespace wf
{
namespace switcher
{

class appmage_switcher_instance_t;

class appmage_switcher_manager_t : public wf::per_output_tracker_mixin_t<appmage_switcher_instance_t>
{
public:
    static appmage_switcher_manager_t& instance();

    void init();
    void fini();
};

} // namespace switcher
} // namespace wf
