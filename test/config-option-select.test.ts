import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import {
  findSelectConfigOption,
  findThinkingConfigOption,
  selectLogicalConfigOption,
} from "../src/shared/config-option-select.ts";
import { configOptionId, reportedExecutionConfig } from "../src/task/index.ts";
import type { ConfigOption } from "../src/types.ts";
import { resetState, setupDOM, teardownDOM } from "./frontend-setup.ts";

describe("shared config-option selection", () => {
  it("prefers exact-id thought_level over an earlier category-only thought_level option (behavior proof)", () => {
    const options: ConfigOption[] = [
      {
        type: "select",
        id: "custom_thinking",
        name: "Custom Thinking",
        category: "thought_level",
        currentValue: "cat-low",
        options: [{ value: "cat-low", name: "Low" }],
      },
      {
        type: "select",
        id: "thought_level",
        name: "Thought Level",
        currentValue: "exact-high",
        options: [{ value: "exact-high", name: "High" }],
      },
    ];

    assert.equal(findThinkingConfigOption(options)?.id, "thought_level");
    assert.equal(
      selectLogicalConfigOption(options, "thinking")?.id,
      "thought_level",
    );
    assert.equal(configOptionId(options, "thinking"), "thought_level");
    assert.deepEqual(reportedExecutionConfig(options), {
      reasoning_effort: "exact-high",
    });
  });

  it("enforces full thinking precedence: reasoning_effort id > thought_level id > thought_level category", () => {
    const allThree: ConfigOption[] = [
      {
        type: "select",
        id: "custom_thinking",
        name: "Custom Thinking",
        category: "thought_level",
        currentValue: "cat",
        options: [{ value: "cat", name: "Cat" }],
      },
      {
        type: "select",
        id: "thought_level",
        name: "Thought Level",
        category: "thought_level",
        currentValue: "tl",
        options: [{ value: "tl", name: "TL" }],
      },
      {
        type: "select",
        id: "reasoning_effort",
        name: "Reasoning Effort",
        category: "thought_level",
        currentValue: "re",
        options: [{ value: "re", name: "RE" }],
      },
    ];

    assert.equal(findThinkingConfigOption(allThree)?.id, "reasoning_effort");
    assert.equal(configOptionId(allThree, "thinking"), "reasoning_effort");

    // Category-only fallback when neither exact id is present
    const categoryOnly: ConfigOption[] = [allThree[0]];
    assert.equal(findThinkingConfigOption(categoryOnly)?.id, "custom_thinking");
    assert.equal(configOptionId(categoryOnly, "thinking"), "custom_thinking");
  });

  it("ignores non-selectable boolean options and keeps exact-id selection for model and mode", () => {
    const options: ConfigOption[] = [
      {
        type: "boolean",
        id: "reasoning_effort",
        name: "Reasoning Toggle",
        category: "thought_level",
        currentValue: true,
      },
      {
        type: "select",
        id: "custom_thinking",
        name: "Custom Thinking",
        category: "thought_level",
        currentValue: "medium",
        options: [{ value: "medium", name: "Medium" }],
      },
      {
        type: "select",
        id: "custom_model",
        name: "Custom Model",
        category: "model",
        currentValue: "m-cat",
        options: [{ value: "m-cat", name: "Cat Model" }],
      },
      {
        type: "select",
        id: "model",
        name: "Model",
        currentValue: "m-exact",
        options: [{ value: "m-exact", name: "Exact Model" }],
      },
      {
        type: "boolean",
        id: "mode",
        name: "Mode Toggle",
        currentValue: false,
      },
    ];

    // Boolean reasoning_effort is skipped -> falls through to selectable category match
    assert.equal(findThinkingConfigOption(options)?.id, "custom_thinking");
    assert.equal(configOptionId(options, "thinking"), "custom_thinking");

    // model matches exact id, never category-only
    assert.equal(findSelectConfigOption(options, "model")?.id, "model");
    assert.equal(selectLogicalConfigOption(options, "model")?.id, "model");
    assert.equal(configOptionId(options, "model"), "model");
    assert.equal(
      selectLogicalConfigOption([options[2]], "model"),
      null,
      "model must not fall back to category match",
    );

    // mode ignores boolean option
    assert.equal(findSelectConfigOption(options, "mode"), null);
    assert.equal(selectLogicalConfigOption(options, "mode"), null);
    assert.equal(configOptionId(options, "mode"), undefined);
  });

  describe("browser state helpers delegate to shared selector", () => {
    let stateMod: typeof import("../public/js/state.ts");

    before(async () => {
      setupDOM();
      stateMod = await import("../public/js/state.ts");
    });

    after(() => {
      teardownDOM();
    });

    beforeEach(() => {
      resetState(stateMod.state, stateMod.dom);
    });

    it("agrees with server configOptionId when category-only precedes exact-id thought_level", () => {
      const options: ConfigOption[] = [
        {
          type: "select",
          id: "custom_thinking",
          name: "Custom Thinking",
          category: "thought_level",
          currentValue: "cat-low",
          options: [{ value: "cat-low", name: "Low" }],
        },
        {
          type: "select",
          id: "thought_level",
          name: "Thought Level",
          currentValue: "exact-high",
          options: [{ value: "exact-high", name: "High" }],
        },
        {
          type: "select",
          id: "model",
          name: "Model",
          currentValue: "m-1",
          options: [{ value: "m-1", name: "Model 1" }],
        },
      ];
      stateMod.state.configOptions = options;

      assert.equal(
        stateMod.getThinkingConfigOption()?.id,
        configOptionId(options, "thinking"),
      );
      assert.equal(stateMod.getThinkingConfigOption()?.id, "thought_level");
      assert.equal(stateMod.getSelectConfigOption("model")?.id, "model");
    });
  });
});
