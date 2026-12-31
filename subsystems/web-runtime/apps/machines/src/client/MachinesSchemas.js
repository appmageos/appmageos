// Literal runtime schemas: same component validation and source-derived contracts.
export const machinesStateSchema = {
  "type": "object",
  "additionalProperties": false
};

export const machinesInventorySchema = {
  "type": "object",
  "properties": {
    "kind": {
      "type": "string",
      "enum": [
        "environments",
        "workloads",
        "components",
        "blueprints",
        "resources",
        "operations",
        "images"
      ]
    },
    "environmentId": {
      "type": "string",
      "maxLength": 64
    },
    "workloadId": {
      "type": "string",
      "maxLength": 64
    },
    "limit": {
      "type": "integer",
      "minimum": 1,
      "maximum": 100
    },
    "offset": {
      "type": "integer",
      "minimum": 0,
      "maximum": 100000
    }
  },
  "required": [
    "kind"
  ],
  "additionalProperties": false
};

export const machinesScopeSelectSchema = {
  "type": "object",
  "properties": {
    "type": {
      "type": "string",
      "enum": [
        "environment",
        "blueprints",
        "images",
        "launchpad"
      ]
    },
    "id": {
      "type": "string",
      "maxLength": 64
    }
  },
  "required": [
    "type"
  ],
  "additionalProperties": false
};

export const machinesTabNewSchema = {
  "type": "object",
  "additionalProperties": false
};

export const machinesTabSelectSchema = {
  "type": "object",
  "properties": {
    "tabId": {
      "type": "string",
      "maxLength": 64
    }
  },
  "required": [
    "tabId"
  ],
  "additionalProperties": false
};

export const machinesTabCloseSchema = {
  "type": "object",
  "properties": {
    "tabId": {
      "type": "string",
      "maxLength": 64
    },
    "endProgram": {
      "type": "boolean"
    }
  },
  "required": [
    "tabId"
  ],
  "additionalProperties": false
};

export const machinesTabRenameSchema = {
  "type": "object",
  "properties": {
    "tabId": {
      "type": "string",
      "maxLength": 64
    },
    "title": {
      "type": "string",
      "maxLength": 64
    }
  },
  "required": [
    "tabId",
    "title"
  ],
  "additionalProperties": false
};

export const machinesWorkloadOpenSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    }
  },
  "required": [
    "id"
  ],
  "additionalProperties": false
};

export const machinesComponentOpenSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    },
    "view": {
      "type": "string",
      "enum": [
        "overview",
        "display",
        "terminal",
        "logs",
        "metrics"
      ]
    },
    "target": {
      "type": "string",
      "enum": [
        "new-tab",
        "current-tab"
      ]
    }
  },
  "required": [
    "id",
    "view"
  ],
  "additionalProperties": false
};

export const machinesRefreshSchema = {
  "type": "object",
  "additionalProperties": false
};

export const machinesEnvironmentCreateSchema = {
  "type": "object",
  "properties": {
    "name": {
      "type": "string",
      "maxLength": 64
    },
    "description": {
      "type": "string",
      "maxLength": 256
    }
  },
  "required": [
    "name"
  ],
  "additionalProperties": false
};

export const machinesEnvironmentDeleteSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    },
    "confirm": {
      "type": "boolean"
    }
  },
  "required": [
    "id",
    "confirm"
  ],
  "additionalProperties": false
};

export const machinesEnvironmentPoliciesUpdateSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    },
    "policies": {
      "type": "object",
      "properties": {
        "lifecycle": {
          "type": "object",
          "properties": {
            "autoStart": {
              "type": "boolean"
            },
            "bootPriority": {
              "type": "integer",
              "minimum": 0,
              "maximum": 100
            },
            "bootDelaySeconds": {
              "type": "integer",
              "minimum": 0,
              "maximum": 3600
            }
          },
          "additionalProperties": false
        },
        "quotas": {
          "type": "object",
          "properties": {
            "maxCpuCores": {
              "type": "integer",
              "minimum": 0,
              "maximum": 1024
            },
            "maxMemoryBytes": {
              "type": "number",
              "minimum": 0,
              "maximum": 1000000000000000
            },
            "maxDiskBytes": {
              "type": "number",
              "minimum": 0,
              "maximum": 10000000000000000
            },
            "allowGpuPassthrough": {
              "type": "boolean"
            }
          },
          "additionalProperties": false
        }
      },
      "additionalProperties": false
    }
  },
  "required": [
    "id",
    "policies"
  ],
  "additionalProperties": false
};

export const machinesWorkloadCreateSchema = {
  "type": "object",
  "properties": {
    "environmentId": {
      "type": "string",
      "maxLength": 64
    },
    "name": {
      "type": "string",
      "maxLength": 64
    },
    "description": {
      "type": "string",
      "maxLength": 256
    }
  },
  "required": [
    "environmentId",
    "name"
  ],
  "additionalProperties": false
};

export const machinesWorkloadStartSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    }
  },
  "required": [
    "id"
  ],
  "additionalProperties": false
};

export const machinesWorkloadStopSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    },
    "force": {
      "type": "boolean"
    }
  },
  "required": [
    "id"
  ],
  "additionalProperties": false
};

export const machinesWorkloadDeleteSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    },
    "confirm": {
      "type": "boolean"
    }
  },
  "required": [
    "id",
    "confirm"
  ],
  "additionalProperties": false
};

export const machinesWorkloadBlueprintSaveSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    },
    "name": {
      "type": "string",
      "maxLength": 64
    }
  },
  "required": [
    "id"
  ],
  "additionalProperties": false
};

export const machinesComponentCreateSchema = {
  "type": "object",
  "properties": {
    "name": {
      "type": "string",
      "maxLength": 64
    },
    "environmentId": {
      "type": "string",
      "maxLength": 64
    },
    "workloadId": {
      "type": "string",
      "maxLength": 64
    },
    "runtimeType": {
      "type": "string",
      "enum": [
        "podman-container",
        "incus-container",
        "incus-vm"
      ]
    },
    "source": {
      "type": "object",
      "properties": {
        "type": {
          "type": "string",
          "enum": [
            "oci",
            "incus-remote",
            "appmage-artifact",
            "local",
            "iso",
            "none"
          ]
        },
        "reference": {
          "type": "string",
          "maxLength": 256
        },
        "alias": {
          "type": "string",
          "maxLength": 256
        },
        "isoPath": {
          "type": "string",
          "maxLength": 512
        },
        "bootPriority": {
          "type": "integer",
          "minimum": 0,
          "maximum": 100
        }
      },
      "required": [
        "type"
      ],
      "additionalProperties": false
    },
    "hardware": {
      "type": "object",
      "properties": {
        "cpu": {
          "type": "object",
          "properties": {
            "cores": {
              "type": "integer",
              "minimum": 1,
              "maximum": 256
            }
          },
          "additionalProperties": false
        },
        "memory": {
          "type": "object",
          "properties": {
            "sizeString": {
              "type": "string",
              "maxLength": 16
            }
          },
          "additionalProperties": false
        },
        "disk": {
          "type": "object",
          "properties": {
            "sizeString": {
              "type": "string",
              "maxLength": 16
            }
          },
          "additionalProperties": false
        },
        "gpu": {
          "type": "object",
          "properties": {
            "type": {
              "type": "string",
              "enum": [
                "none",
                "virgl",
                "passthrough"
              ]
            }
          },
          "additionalProperties": false
        }
      },
      "additionalProperties": false
    },
    "security": {
      "type": "object",
      "properties": {
        "secureboot": {
          "type": "boolean"
        },
        "tpm": {
          "type": "boolean"
        },
        "nesting": {
          "type": "boolean"
        }
      },
      "additionalProperties": false
    },
    "ephemeral": {
      "type": "boolean"
    },
    "ports": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "host": {
            "type": "integer",
            "minimum": 1,
            "maximum": 65535
          },
          "container": {
            "type": "integer",
            "minimum": 1,
            "maximum": 65535
          },
          "protocol": {
            "type": "string",
            "enum": [
              "tcp",
              "udp"
            ]
          },
          "openToNetwork": {
            "type": "boolean"
          }
        },
        "required": [
          "host",
          "container"
        ],
        "additionalProperties": false
      },
      "maxItems": 32
    },
    "mounts": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "host": {
            "type": "string",
            "maxLength": 512
          },
          "container": {
            "type": "string",
            "maxLength": 512
          },
          "readOnly": {
            "type": "boolean"
          }
        },
        "required": [
          "host",
          "container"
        ],
        "additionalProperties": false
      },
      "maxItems": 32
    },
    "usbDevices": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "vendorId": {
            "type": "string",
            "maxLength": 8
          },
          "productId": {
            "type": "string",
            "maxLength": 8
          }
        },
        "required": [
          "vendorId",
          "productId"
        ],
        "additionalProperties": false
      },
      "maxItems": 16
    },
    "devices": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "path": {
            "type": "string",
            "maxLength": 256
          },
          "containerPath": {
            "type": "string",
            "maxLength": 256
          }
        },
        "required": [
          "path"
        ],
        "additionalProperties": false
      },
      "maxItems": 16
    },
    "environment": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "name": {
            "type": "string",
            "maxLength": 128
          },
          "value": {
            "type": "string",
            "maxLength": 1024
          }
        },
        "required": [
          "name",
          "value"
        ],
        "additionalProperties": false
      },
      "maxItems": 64
    },
    "command": {
      "type": "string",
      "maxLength": 1024
    },
    "networkMode": {
      "type": "string",
      "enum": [
        "bridge",
        "host"
      ]
    },
    "start": {
      "type": "boolean"
    }
  },
  "required": [
    "name",
    "environmentId",
    "runtimeType",
    "source"
  ],
  "additionalProperties": false
};

export const machinesComponentStartSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    }
  },
  "required": [
    "id"
  ],
  "additionalProperties": false
};

export const machinesComponentStopSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    },
    "force": {
      "type": "boolean"
    }
  },
  "required": [
    "id"
  ],
  "additionalProperties": false
};

export const machinesComponentRestartSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    }
  },
  "required": [
    "id"
  ],
  "additionalProperties": false
};

export const machinesComponentPortsCloseSchema = machinesComponentRestartSchema;

export const machinesComponentPauseSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    }
  },
  "required": [
    "id"
  ],
  "additionalProperties": false
};

export const machinesComponentUnpauseSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    }
  },
  "required": [
    "id"
  ],
  "additionalProperties": false
};

export const machinesComponentResetSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    },
    "confirm": {
      "type": "boolean"
    }
  },
  "required": [
    "id",
    "confirm"
  ],
  "additionalProperties": false
};

export const machinesComponentDeleteSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    },
    "confirm": {
      "type": "boolean"
    }
  },
  "required": [
    "id",
    "confirm"
  ],
  "additionalProperties": false
};

export const machinesComponentHardwareUpdateSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    },
    "cpuCores": {
      "type": "integer",
      "minimum": 1,
      "maximum": 256
    },
    "memoryMb": {
      "type": "integer",
      "minimum": 256,
      "maximum": 4194304
    },
    "diskGb": {
      "type": "integer",
      "minimum": 1,
      "maximum": 65536
    }
  },
  "required": [
    "id"
  ],
  "additionalProperties": false
};

export const machinesComponentDevicesListSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    }
  },
  "required": [
    "id"
  ],
  "additionalProperties": false
};

export const machinesComponentIsoInsertSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    },
    "path": {
      "type": "string",
      "maxLength": 4096
    },
    "startFrom": {
      "type": "boolean"
    }
  },
  "required": [
    "id",
    "path"
  ],
  "additionalProperties": false
};

export const machinesComponentFolderShareSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    },
    "path": {
      "type": "string",
      "maxLength": 4096
    },
    "guestPath": {
      "type": "string",
      "maxLength": 1024
    },
    "readOnly": {
      "type": "boolean"
    }
  },
  "required": [
    "id",
    "path",
    "guestPath"
  ],
  "additionalProperties": false
};

export const machinesComponentUsbConnectSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    },
    "usb": {
      "type": "string",
      "maxLength": 9
    }
  },
  "required": [
    "id",
    "usb"
  ],
  "additionalProperties": false
};

export const machinesComponentDeviceRemoveSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    },
    "device": {
      "type": "string",
      "maxLength": 64
    }
  },
  "required": [
    "id",
    "device"
  ],
  "additionalProperties": false
};

export const machinesComponentLogsReadSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    },
    "tail": {
      "type": "integer",
      "minimum": 1,
      "maximum": 200
    }
  },
  "required": [
    "id"
  ],
  "additionalProperties": false
};

export const machinesTerminalInputSendSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    },
    "text": {
      "type": "string",
      "maxLength": 1024
    },
    "enter": {
      "type": "boolean"
    },
    "confirm": {
      "type": "boolean"
    }
  },
  "required": [
    "id",
    "text",
    "confirm"
  ],
  "additionalProperties": false
};

export const machinesConsoleAutoscaleSetSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    },
    "enabled": {
      "type": "boolean"
    }
  },
  "required": [
    "id",
    "enabled"
  ],
  "additionalProperties": false
};

export const machinesConsoleFullscreenSetSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    },
    "enabled": {
      "type": "boolean"
    }
  },
  "required": [
    "id",
    "enabled"
  ],
  "additionalProperties": false
};

export const machinesConsoleCursorCaptureSetSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    },
    "captured": {
      "type": "boolean"
    }
  },
  "required": [
    "id",
    "captured"
  ],
  "additionalProperties": false
};

export const machinesConsoleHudPinSetSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    },
    "pinned": {
      "type": "boolean"
    }
  },
  "required": [
    "id",
    "pinned"
  ],
  "additionalProperties": false
};

export const machinesConsoleKeySendSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    },
    "combo": {
      "type": "string",
      "enum": [
        "ctrl-alt-del",
        "ctrl-alt-backspace",
        "ctrl-esc",
        "alt-tab",
        "super",
        "ctrl-alt-f1",
        "ctrl-alt-f2",
        "ctrl-alt-f3",
        "ctrl-alt-f4",
        "ctrl-alt-f5",
        "ctrl-alt-f6",
        "ctrl-alt-f7",
        "ctrl-alt-f8",
        "ctrl-alt-f9",
        "ctrl-alt-f10",
        "ctrl-alt-f11",
        "ctrl-alt-f12"
      ]
    }
  },
  "required": [
    "id",
    "combo"
  ],
  "additionalProperties": false
};

export const machinesConsoleScreenshotTakeSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    }
  },
  "required": [
    "id"
  ],
  "additionalProperties": false
};

export const machinesConsoleReconnectSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    }
  },
  "required": [
    "id"
  ],
  "additionalProperties": false
};

export const machinesResourceDeleteSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    },
    "confirm": {
      "type": "boolean"
    }
  },
  "required": [
    "id",
    "confirm"
  ],
  "additionalProperties": false
};

export const machinesBlueprintCreateSchema = {
  "type": "object",
  "properties": {
    "blueprint": {
      "type": "object",
      "properties": {
        "id": {
          "type": "string",
          "maxLength": 96
        },
        "metadata": {
          "type": "object",
          "properties": {
            "name": {
              "type": "string",
              "maxLength": 64
            },
            "description": {
              "type": "string",
              "maxLength": 256
            },
            "category": {
              "type": "string",
              "maxLength": 32
            }
          },
          "required": [
            "name"
          ],
          "additionalProperties": false
        },
        "components": {
          "type": "array",
          "items": {
            "type": "object",
            "properties": {
              "name": {
                "type": "string",
                "maxLength": 64
              },
              "runtimeType": {
                "type": "string",
                "enum": [
                  "podman-container",
                  "incus-container",
                  "incus-vm"
                ]
              },
              "source": {
                "type": "object",
                "properties": {
                  "type": {
                    "type": "string",
                    "enum": [
                      "oci",
                      "incus-remote"
                    ]
                  },
                  "reference": {
                    "type": "string",
                    "maxLength": 256
                  }
                },
                "required": [
                  "type",
                  "reference"
                ],
                "additionalProperties": false
              },
              "environment": {
                "type": "array",
                "maxItems": 32,
                "items": {
                  "type": "object",
                  "properties": {
                    "name": {
                      "type": "string",
                      "maxLength": 64
                    },
                    "value": {
                      "type": "string",
                      "maxLength": 1024
                    }
                  },
                  "required": [
                    "name",
                    "value"
                  ],
                  "additionalProperties": false
                }
              },
              "ports": {
                "type": "array",
                "maxItems": 16,
                "items": {
                  "type": "object",
                  "properties": {
                    "host": {
                      "type": "integer",
                      "minimum": 1,
                      "maximum": 65535
                    },
                    "container": {
                      "type": "integer",
                      "minimum": 1,
                      "maximum": 65535
                    },
                    "protocol": {
                      "type": "string",
                      "enum": [
                        "tcp",
                        "udp"
                      ]
                    }
                  },
                  "required": [
                    "container"
                  ],
                  "additionalProperties": false
                }
              },
              "dependsOn": {
                "type": "array",
                "maxItems": 16,
                "items": {
                  "type": "string",
                  "maxLength": 64
                }
              }
            },
            "required": [
              "name",
              "runtimeType",
              "source"
            ],
            "additionalProperties": false
          },
          "maxItems": 32
        }
      },
      "required": [
        "id",
        "metadata",
        "components"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "blueprint"
  ],
  "additionalProperties": false
};

export const machinesBlueprintDeploySchema = {
  "type": "object",
  "properties": {
    "blueprintId": {
      "type": "string",
      "maxLength": 96
    },
    "environmentId": {
      "type": "string",
      "maxLength": 64
    },
    "parameters": {
      "type": "array",
      "maxItems": 32,
      "items": {
        "type": "object",
        "properties": {
          "name": {
            "type": "string",
            "maxLength": 64
          },
          "value": {
            "type": "string",
            "maxLength": 1024
          }
        },
        "required": [
          "name",
          "value"
        ],
        "additionalProperties": false
      }
    }
  },
  "required": [
    "blueprintId",
    "environmentId"
  ],
  "additionalProperties": false
};

export const machinesBlueprintDeleteSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 96
    },
    "confirm": {
      "type": "boolean"
    }
  },
  "required": [
    "id",
    "confirm"
  ],
  "additionalProperties": false
};

export const machinesStorageReadSchema = {
  "type": "object",
  "properties": {},
  "additionalProperties": false
};

export const machinesStorageGrowSchema = {
  "type": "object",
  "properties": {
    "sizeGb": {
      "type": "integer",
      "minimum": 1,
      "maximum": 1048576
    }
  },
  "required": [
    "sizeGb"
  ],
  "additionalProperties": false
};

export const machinesImagePullSchema = {
  "type": "object",
  "properties": {
    "type": {
      "type": "string",
      "enum": [
        "container",
        "vm",
        "system-container",
        "oci",
        "incus-vm",
        "incus-container"
      ]
    },
    "reference": {
      "type": "string",
      "maxLength": 256
    }
  },
  "required": [
    "type",
    "reference"
  ],
  "additionalProperties": false
};

export const machinesImageDeleteSchema = {
  "type": "object",
  "properties": {
    "type": {
      "type": "string",
      "enum": [
        "container",
        "vm",
        "system-container",
        "oci",
        "incus-vm",
        "incus-container"
      ]
    },
    "id": {
      "type": "string",
      "maxLength": 128
    },
    "confirm": {
      "type": "boolean"
    }
  },
  "required": [
    "type",
    "id",
    "confirm"
  ],
  "additionalProperties": false
};

export const machinesOperationCancelSchema = {
  "type": "object",
  "properties": {
    "id": {
      "type": "string",
      "maxLength": 64
    }
  },
  "required": [
    "id"
  ],
  "additionalProperties": false
};
