// Auto-synced ColabReel Studio tool definitions for bridge-created sessions.
export const STUDIO_TOOLS = [
  {
    "name": "studio_read_context",
    "description": "读取当前工作区、工作流、选择与参考槽。工作流的 held_gpus 提供可选的已持有 GPU endpoint。",
    "parameters": {
      "type": "object",
      "properties": {},
      "required": [],
      "additionalProperties": false
    }
  },
  {
    "name": "studio_get_catalog",
    "description": "查询创作参数和节点目录。",
    "parameters": {
      "type": "object",
      "properties": {
        "section": {
          "type": "string",
          "enum": [
            "image",
            "video",
            "comfy",
            "limits",
            "nodes"
          ]
        }
      },
      "required": [
        "section"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "studio_list_templates",
    "description": "列出工作流模板。",
    "parameters": {
      "type": "object",
      "properties": {},
      "required": [],
      "additionalProperties": false
    }
  },
  {
    "name": "studio_manage_template",
    "description": "保存当前工作流为自定义模板，或删除自定义模板。",
    "parameters": {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "enum": [
            "save",
            "delete"
          ]
        },
        "template_id": {
          "type": "string"
        },
        "name": {
          "type": "string"
        }
      },
      "required": [
        "op"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "studio_list_runs",
    "description": "查看工作流运行记录和草稿。",
    "parameters": {
      "type": "object",
      "properties": {
        "limit": {
          "type": "integer",
          "minimum": 1,
          "maximum": 40
        }
      },
      "required": [],
      "additionalProperties": false
    }
  },
  {
    "name": "studio_create_draft",
    "description": "从模板、工作流定义或当前草稿创建运行记录。",
    "parameters": {
      "type": "object",
      "properties": {
        "template_id": {
          "type": "string"
        },
        "definition": {
          "type": "object"
        },
        "topic": {
          "type": "string"
        },
        "request_id": {
          "type": "string"
        }
      },
      "required": [],
      "additionalProperties": false
    }
  },
  {
    "name": "studio_read_workflow",
    "description": "读取当前工作流的主题、变量、步骤、选择和运行状态。",
    "parameters": {
      "type": "object",
      "properties": {},
      "required": [],
      "additionalProperties": false
    }
  },
  {
    "name": "studio_list_nodes",
    "description": "列出可编排的节点。指定 step_type 可取得参数和默认值。",
    "parameters": {
      "type": "object",
      "properties": {
        "step_type": {
          "type": "string"
        }
      },
      "required": [],
      "additionalProperties": false
    }
  },
  {
    "name": "studio_edit_workflow",
    "description": "用 operations 编辑草稿（最多 64 项）。remove_step 自动清理下游引用；name/enabled/pause_after/position 放在 operation 顶层，节点参数放在 config。",
    "parameters": {
      "type": "object",
      "properties": {
        "operations": {
          "type": "array",
          "items": {
            "type": "object",
            "properties": {
              "op": {
                "type": "string",
                "enum": [
                  "set_topic",
                  "rename_workflow",
                  "add_step",
                  "update_step",
                  "move_step",
                  "remove_step",
                  "set_variable",
                  "remove_variable"
                ]
              },
              "step_id": {
                "type": "string",
                "pattern": "^[A-Za-z0-9_-]{1,48}$",
                "description": "节点操作必填。新增时取未占用的 ID，修改时用当前工作流中的 ID。"
              },
              "step_type": {
                "type": "string",
                "enum": [
                  "asset_input",
                  "llm_script",
                  "web_asset_fetch",
                  "image_gen",
                  "h3_prompt",
                  "video_gen",
                  "video_stitch"
                ],
                "description": "add_step 必填，从 studio_list_nodes 选择。"
              },
              "after": {
                "type": "string",
                "description": "Display position only. Empty means first, omit on add to append. Wire inputs through config."
              },
              "name": {
                "type": "string",
                "description": "节点显示名或变量名（放在操作顶层，不要放在 config 里）。"
              },
              "text": {
                "type": "string"
              },
              "enabled": {
                "type": "boolean",
                "description": "步骤启用开关（放在操作顶层，不要放在 config 里）。"
              },
              "pause_after": {
                "type": "boolean",
                "description": "执行完后暂停开关（放在操作顶层，不要放在 config 里）。"
              },
              "config": {
                "type": "object",
                "description": "仅放该节点 config 里的字段（name/enabled/pause_after/position 放操作顶层）。输入端口填上游节点 ID（多输入端口传有序列表），空串或空列表断开连线。"
              },
              "position": {
                "type": "object",
                "properties": {
                  "x": {
                    "type": "number"
                  },
                  "y": {
                    "type": "number"
                  }
                },
                "required": [
                  "x",
                  "y"
                ],
                "additionalProperties": false
              },
              "value": {
                "description": "Workflow variable value (text, number or boolean)."
              }
            },
            "required": [
              "op"
            ],
            "additionalProperties": false
          },
          "minItems": 1,
          "maxItems": 64
        }
      },
      "required": [
        "operations"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "studio_validate_workflow",
    "description": "检查当前草稿的连线、素材和变量引用。",
    "parameters": {
      "type": "object",
      "properties": {},
      "required": [],
      "additionalProperties": false
    }
  },
  {
    "name": "studio_manage_run_assets",
    "description": "查看运行素材、向 asset_input 或 image_gen 步骤绑定作品库图片，或移除该运行的素材和引用。",
    "parameters": {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "enum": [
            "list",
            "bind_rounds",
            "remove"
          ]
        },
        "run_id": {
          "type": "string"
        },
        "step_id": {
          "type": "string"
        },
        "round_ids": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "minItems": 1,
          "maxItems": 32
        },
        "filename": {
          "type": "string"
        }
      },
      "required": [
        "op"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "studio_read_shots",
    "description": "读取分镜或视频提示词步骤的镜头、字段版本、关联画面和片段。",
    "parameters": {
      "type": "object",
      "properties": {
        "run_id": {
          "type": "string"
        },
        "step_id": {
          "type": "string"
        }
      },
      "required": [],
      "additionalProperties": false
    }
  },
  {
    "name": "studio_rewrite_prompt",
    "description": "先传 instruction 读取当前素材和写作要求。在本轮写好各稿，再传 plan_id 和 texts 生成候选卡。",
    "parameters": {
      "type": "object",
      "properties": {
        "target": {
          "type": "string",
          "enum": [
            "shots",
            "composer"
          ]
        },
        "run_id": {
          "type": "string"
        },
        "step_id": {
          "type": "string"
        },
        "shot_ids": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "minItems": 0,
          "maxItems": 8
        },
        "field": {
          "type": "string",
          "enum": [
            "keyframe_prompt",
            "video_prompt",
            "prompt"
          ]
        },
        "instruction": {
          "type": "string"
        },
        "reference_round_ids": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "minItems": 0,
          "maxItems": 6
        },
        "plan_id": {
          "type": "string"
        },
        "texts": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "minItems": 1,
          "maxItems": 8
        }
      },
      "required": [],
      "additionalProperties": false
    }
  },
  {
    "name": "studio_apply_shot_edits",
    "description": "用户明确要求写回时，按提案或镜头字段版本采用修改。",
    "parameters": {
      "type": "object",
      "properties": {
        "proposal_id": {
          "type": "string"
        },
        "run_id": {
          "type": "string"
        },
        "step_id": {
          "type": "string"
        },
        "atomicity": {
          "type": "string",
          "enum": [
            "all",
            "per_shot"
          ]
        },
        "edits": {
          "type": "array",
          "items": {
            "type": "object",
            "properties": {
              "shot_id": {
                "type": "string"
              },
              "field": {
                "type": "string",
                "enum": [
                  "keyframe_prompt",
                  "video_prompt",
                  "prompt",
                  "audio_notes",
                  "search_query"
                ]
              },
              "generation": {
                "type": "integer"
              },
              "expected_version": {
                "type": "integer"
              },
              "value": {
                "type": "string"
              }
            },
            "required": [
              "shot_id",
              "field",
              "generation",
              "expected_version",
              "value"
            ],
            "additionalProperties": false
          },
          "minItems": 1,
          "maxItems": 32
        }
      },
      "required": [],
      "additionalProperties": false
    }
  },
  {
    "name": "studio_undo_change",
    "description": "撤销指定的镜头改动。",
    "parameters": {
      "type": "object",
      "properties": {
        "undo_id": {
          "type": "string"
        }
      },
      "required": [
        "undo_id"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "studio_request_run",
    "description": "用户要求执行时向编辑器提交运行操作。已有运行可指定 step_id；single_step 为 true 时仅运行该步。若用户在助手界面开启了自动确认，可传 auto_confirm=true 直接启动。",
    "parameters": {
      "type": "object",
      "properties": {
        "step_id": {
          "type": "string"
        },
        "single_step": {
          "type": "boolean"
        },
        "auto_confirm": {
          "type": "boolean"
        }
      },
      "required": [],
      "additionalProperties": false
    }
  },
  {
    "name": "studio_run_status",
    "description": "查看进度和日志，或停止一个明确指定的工作流运行。watch 支持可选 wait_until 和 timeout_ms 阻塞等待状态变化。",
    "parameters": {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "enum": [
            "watch",
            "cancel"
          ]
        },
        "run_id": {
          "type": "string"
        },
        "log_offset": {
          "type": "integer",
          "minimum": 0,
          "maximum": 2147483647
        },
        "wait_until": {
          "type": "string",
          "enum": [
            "terminal",
            "paused_or_terminal",
            "changed"
          ]
        },
        "timeout_ms": {
          "type": "integer",
          "minimum": 0,
          "maximum": 60000
        }
      },
      "required": [
        "op"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "studio_find_assets",
    "description": "按关键词、精确作品编号列表、时间范围、媒体类型或收藏筛选作品库。",
    "parameters": {
      "type": "object",
      "properties": {
        "query": {
          "type": "string"
        },
        "kind": {
          "type": "string",
          "enum": [
            "image",
            "video"
          ]
        },
        "starred": {
          "type": "boolean"
        },
        "round_ids": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "minItems": 1,
          "maxItems": 50
        },
        "created_after": {
          "type": "integer",
          "minimum": 0,
          "description": "Unix 时间戳（秒），筛选不早于此时刻的作品"
        },
        "created_before": {
          "type": "integer",
          "minimum": 0,
          "description": "Unix 时间戳（秒），筛选不晚于此时刻的作品"
        },
        "offset": {
          "type": "integer",
          "minimum": 0,
          "maximum": 10000
        },
        "limit": {
          "type": "integer",
          "minimum": 1,
          "maximum": 50
        }
      },
      "required": [],
      "additionalProperties": false
    }
  },
  {
    "name": "studio_inspect_asset",
    "description": "读取单件作品的尺寸、时长、来源和生成参数。",
    "parameters": {
      "type": "object",
      "properties": {
        "round_id": {
          "type": "string"
        }
      },
      "required": [
        "round_id"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "studio_edit_media",
    "description": "裁剪图片、从视频取帧或保存一段视频。图片裁框用原图像素，视频用秒。",
    "parameters": {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "enum": [
            "crop",
            "extract_frame",
            "clip_video"
          ]
        },
        "round_id": {
          "type": "string"
        },
        "x": {
          "type": "integer",
          "minimum": 0,
          "maximum": 20000
        },
        "y": {
          "type": "integer",
          "minimum": 0,
          "maximum": 20000
        },
        "width": {
          "type": "integer",
          "minimum": 1,
          "maximum": 20000
        },
        "height": {
          "type": "integer",
          "minimum": 1,
          "maximum": 20000
        },
        "position": {
          "type": "string",
          "enum": [
            "first",
            "time",
            "last"
          ]
        },
        "time_s": {
          "type": "number",
          "minimum": 0
        },
        "start_s": {
          "type": "number",
          "minimum": 0
        },
        "end_s": {
          "type": "number",
          "minimum": 0
        },
        "mute": {
          "type": "boolean"
        }
      },
      "required": [
        "op",
        "round_id"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "studio_prepare_mask",
    "description": "为图片保存归一化笔迹，或打开画笔选区。",
    "parameters": {
      "type": "object",
      "properties": {
        "source_id": {
          "type": "string"
        },
        "strokes": {
          "type": "array",
          "items": {
            "type": "object",
            "properties": {
              "size": {
                "type": "number",
                "exclusiveMinimum": 0,
                "maximum": 1
              },
              "points": {
                "type": "array",
                "items": {
                  "type": "array",
                  "items": {
                    "type": "number",
                    "minimum": 0,
                    "maximum": 1
                  },
                  "minItems": 2,
                  "maxItems": 2
                },
                "minItems": 1,
                "maxItems": 12000
              }
            },
            "required": [
              "size",
              "points"
            ],
            "additionalProperties": false
          },
          "minItems": 1,
          "maxItems": 256
        }
      },
      "required": [
        "source_id"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "studio_references",
    "description": "读取或调整首帧、尾帧、视频和有序参考图。append 在末尾添加，reference_id 可原位替换。",
    "parameters": {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "enum": [
            "read",
            "use_round",
            "remove",
            "clear"
          ]
        },
        "slot": {
          "type": "string",
          "enum": [
            "first",
            "last",
            "video"
          ]
        },
        "round_id": {
          "type": "string"
        },
        "reference_id": {
          "type": "string"
        },
        "append": {
          "type": "boolean"
        }
      },
      "required": [
        "op"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "studio_library_actions",
    "description": "收藏、移入回收站、查看回收站或恢复单件作品。",
    "parameters": {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "enum": [
            "star",
            "trash",
            "list_trash",
            "restore"
          ]
        },
        "round_id": {
          "type": "string"
        },
        "starred": {
          "type": "boolean"
        },
        "offset": {
          "type": "integer",
          "minimum": 0,
          "maximum": 10000
        },
        "limit": {
          "type": "integer",
          "minimum": 1,
          "maximum": 24
        }
      },
      "required": [
        "op"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "studio_presets",
    "description": "列出、保存、删除创作参数预设，或解析 ComfyUI 模型链接。",
    "parameters": {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "enum": [
            "list",
            "save",
            "delete",
            "parse_comfy_link"
          ]
        },
        "kind": {
          "type": "string",
          "enum": [
            "studio",
            "comfy"
          ]
        },
        "preset_id": {
          "type": "string"
        },
        "url": {
          "type": "string"
        },
        "preset": {
          "type": "object",
          "description": "名称和创作参数（name、mode、model、comfy、width、height、steps、cfg 等）。"
        }
      },
      "required": [
        "op"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "studio_generation",
    "description": "edit_composer 修改草稿；prepare 预检并返回 backend_probe、ref_applied 和警告；submit_image/submit_video 创建确认卡（若助手开启自动确认可传 auto_confirm=true，传 retry_once=true 可在失败后自动重试一次）。",
    "parameters": {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "enum": [
            "edit_composer",
            "prepare",
            "submit_image",
            "submit_video"
          ]
        },
        "idempotency_key": {
          "type": "string",
          "pattern": "^[A-Za-z0-9_.:-]{1,96}$",
          "description": "submit_image/submit_video 必填；已取消的同键允许直接重提。"
        },
        "auto_confirm": {
          "type": "boolean"
        },
        "retry_once": {
          "type": "boolean"
        },
        "spec": {
          "type": "object",
          "description": "创作参数：prompt、mode、model（图片和视频均支持）、engine、comfy、loras、width、height、steps、cfg、seed、count、workflow、video_task、num_frames、offload_mode、reference_round_ids、last_frame_round_id、video_round_id、mask_id、has_image、has_last_image、chain、lint、pose_guard。"
        }
      },
      "required": [
        "op"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "studio_jobs",
    "description": "查看、分页筛选、等待、取消或重开/重试任务与操作。list 支持 limit/offset/status；retry 支持失败或已取消的 operation_id；watch 支持 wait_until 与 timeout_ms。",
    "parameters": {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "enum": [
            "list",
            "read",
            "cancel",
            "retry",
            "watch"
          ]
        },
        "job_id": {
          "type": "string"
        },
        "operation_id": {
          "type": "string"
        },
        "limit": {
          "type": "integer",
          "minimum": 1,
          "maximum": 50
        },
        "offset": {
          "type": "integer",
          "minimum": 0,
          "maximum": 10000
        },
        "status": {
          "type": "string",
          "enum": [
            "awaiting_approval",
            "queued",
            "running",
            "partial",
            "done",
            "failed",
            "canceled",
            "unknown",
            "error"
          ]
        },
        "wait_until": {
          "type": "string",
          "enum": [
            "terminal",
            "running",
            "changed"
          ]
        },
        "timeout_ms": {
          "type": "integer",
          "minimum": 0,
          "maximum": 60000
        },
        "auto_confirm": {
          "type": "boolean"
        }
      },
      "required": [
        "op"
      ],
      "additionalProperties": false
    }
  }
]
