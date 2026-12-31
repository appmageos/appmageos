#pragma once

#include <memory>

#include "workspace-mode.hpp"

namespace wf::workspace_mode
{
/**
 * The workspaces for other programs (ext-workspace-v1): one group with every monitor when all switch together, else
 * one group for each monitor. A program may ask to switch; adding, removing and renaming stay with Settings.
 */
class workspace_protocol_t
{
  public:
    explicit workspace_protocol_t(workspace_mode_t& mode);
    ~workspace_protocol_t();
    void init();
    void fini();

  private:
    struct impl;
    std::unique_ptr<impl> priv;
};
}
