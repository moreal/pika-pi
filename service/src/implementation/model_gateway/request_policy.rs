use serde_json::{Map, Value};

pub(super) fn accepts(request: &Map<String, Value>) -> bool {
    request.keys().all(|key| {
        matches!(
            key.as_str(),
            "client_metadata"
                | "include"
                | "input"
                | "instructions"
                | "max_output_tokens"
                | "model"
                | "parallel_tool_calls"
                | "prompt_cache_key"
                | "reasoning"
                | "store"
                | "stream"
                | "text"
                | "tool_choice"
                | "tools"
        )
    }) && request.get("input").is_some_and(input)
        && request
            .get("store")
            .is_none_or(|value| value.as_bool() == Some(false))
        && request
            .get("tools")
            .is_none_or(|tools| local_tools(tools, 0))
        && request.get("tool_choice").is_none_or(tool_choice)
        && request.get("include").is_none_or(|include| {
            include.as_array().is_some_and(|items| {
                items
                    .iter()
                    .all(|item| item == "reasoning.encrypted_content")
            })
        })
}

fn input(value: &Value) -> bool {
    value.is_string()
        || value
            .as_array()
            .is_some_and(|items| items.iter().all(input_item))
}

fn input_item(item: &Value) -> bool {
    match item["type"].as_str() {
        None | Some("message") => text_content(&item["content"]),
        Some("additional_tools") => local_tools(&item["tools"], 0),
        Some("function_call" | "custom_tool_call" | "reasoning") => true,
        Some("function_call_output" | "custom_tool_call_output") => text_content(&item["output"]),
        _ => false,
    }
}

fn text_content(value: &Value) -> bool {
    value.is_string()
        || value.as_array().is_some_and(|items| {
            items.iter().all(|item| {
                matches!(item["type"].as_str(), Some("input_text" | "output_text"))
                    && item["text"].is_string()
            })
        })
}

fn local_tools(value: &Value, depth: usize) -> bool {
    value.as_array().is_some_and(|tools| {
        tools.iter().all(|tool| match tool["type"].as_str() {
            Some("function" | "custom") => tool["name"].is_string(),
            Some("namespace") if depth < 4 => {
                tool["name"].is_string() && local_tools(&tool["tools"], depth + 1)
            }
            _ => false,
        })
    })
}

fn tool_choice(value: &Value) -> bool {
    matches!(value.as_str(), Some("none" | "auto" | "required"))
        || matches!(value["type"].as_str(), Some("function" | "custom"))
            && value["name"].is_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn allows_codex_text_turns_and_local_tool_namespaces() {
        let request = json!({
            "model":"test", "stream":true, "store":false, "tool_choice":"auto",
            "include":["reasoning.encrypted_content"],
            "input":[
                {"type":"additional_tools","tools":[{"type":"namespace","name":"local","tools":[
                    {"type":"function","name":"exec_command","parameters":{"type":"object"}}
                ]}]},
                {"type":"message","role":"user","content":[{"type":"input_text","text":"Inspect the patch."}]},
                {"type":"reasoning","encrypted_content":"opaque"},
                {"type":"function_call","name":"exec_command","arguments":"{}"},
                {"type":"function_call_output","output":"Verification passed."}
            ],
            "text":{"format":{"type":"json_schema","name":"result","schema":{"type":"object"}}}
        });
        assert!(accepts(request.as_object().unwrap()));
    }

    #[test]
    fn rejects_hosted_state_tools_and_external_inputs() {
        for request in [
            json!({"input":"inspect","background":true}),
            json!({"input":"inspect","store":true}),
            json!({"input":"inspect","previous_response_id":"resp_1"}),
            json!({"input":"inspect","service_tier":"priority"}),
            json!({"input":"inspect","tools":[{"type":"web_search"}]}),
            json!({"input":"inspect","tool_choice":{"type":"file_search"}}),
            json!({"input":[{"type":"additional_tools","tools":[
                {"type":"namespace","name":"remote","tools":[{"type":"mcp"}]}
            ]}]}),
            json!({"input":[{"type":"message","content":[
                {"type":"input_file","file_id":"file_1"}
            ]}]}),
            json!({"input":[{"type":"item_reference","id":"item_1"}]}),
            json!({"input":[{"type":"function_call_output","output":[
                {"type":"input_image","image_url":"https://example.org/screenshot"}
            ]}]}),
        ] {
            assert!(!accepts(request.as_object().unwrap()), "{request}");
        }
    }
}
