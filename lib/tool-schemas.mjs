// Auto-synced ColabReel Studio tool definitions for bridge-created sessions.
export const STUDIO_TOOLS = [
  {
    "name": "studio_read_context",
    "description": "读取当前工作区、工作流、选择与参考槽。",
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
    "description": "用 operations 编辑草稿。add_step 需 step_id、step_type，update_step 需已有 step_id。连线修改消费节点 config 的输入字段。",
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
                "description": "Preceding step id. Empty means first. Omit on add to append."
              },
              "name": {
                "type": "string"
              },
              "text": {
                "type": "string"
              },
              "enabled": {
                "type": "boolean"
              },
              "pause_after": {
                "type": "boolean"
              },
              "config": {
                "type": "object",
                "description": "Only the changed fields from this step's config."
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
          "maxItems": 32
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
    "description": "查看运行素材、绑定作品库图片或移除该运行的素材和引用。",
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
    "description": "用户要求执行时向编辑器提交运行操作。已有运行可指定 step_id；single_step 为 true 时仅运行该步，默认 false 从该步起跑完。",
    "parameters": {
      "type": "object",
      "properties": {
        "step_id": {
          "type": "string"
        },
        "single_step": {
          "type": "boolean"
        }
      },
      "required": [],
      "additionalProperties": false
    }
  },
  {
    "name": "studio_run_status",
    "description": "查看进度和日志，或停止一个明确指定的工作流运行。",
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
    "description": "按关键词、媒体类型或收藏筛选作品库。",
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
    "description": "edit_composer 修改草稿。prepare 只预检。创建待用户确认的卡片用 submit_image 或 submit_video，返回 operation_id。",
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
          "description": "submit_image/submit_video 必填，同一请求重试沿用原键。"
        },
        "spec": {
          "type": "object",
          "description": "创作参数：prompt、mode、model、engine、comfy、loras、width、height、steps、cfg、seed、count、workflow、video_task、num_frames、offload_mode、reference_round_ids、last_frame_round_id、video_round_id、mask_id、has_image、has_last_image、chain。"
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
    "description": "查看任务或操作状态，按任务 ID 停止，或打开失败操作供用户重试。",
    "parameters": {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "enum": [
            "list",
            "read",
            "cancel",
            "retry"
          ]
        },
        "job_id": {
          "type": "string"
        },
        "operation_id": {
          "type": "string"
        }
      },
      "required": [
        "op"
      ],
      "additionalProperties": false
    }
  }
]
