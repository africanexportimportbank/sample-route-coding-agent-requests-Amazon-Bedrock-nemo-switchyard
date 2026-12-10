// Provider and model logos in the model list of the Chat page.
//
// The model list of LiteLLM's Chat page (the "Model Hub" picker) draws the same
// chat icon on every row: that list has no logo code, unlike the Models pages.
// This script replaces the icon of each row with a logo the UI already ships in
// /ui/assets/logos: the model vendor when the name tells it (Claude, Nova,
// Mistral, ...), else the provider the row names (Amazon Bedrock, Google). It
// loads nothing from outside the gateway.
//
// docker/gateway/Dockerfile copies it into the UI and adds one script tag to
// each UI page (switchyard_gateway/ui_patch.py). It depends on the markup of
// the picker; when LiteLLM changes that markup the rows keep the chat icon and
// nothing else breaks. Revisit it on a LiteLLM upgrade.
(function () {
  'use strict';
  var script = document.currentScript;
  var logos = script ? script.src.replace(/afxm\/[^/]*$/, 'logos/') : '/ui/assets/logos/';
  // First match wins. The name is the model group: bedrock/eu.anthropic.claude-..., claude-sonnet, gemini-...
  var VENDORS = [
    [/anthropic|claude/, 'claude.svg'],
    [/amazon|nova|titan/, 'aws.svg'],
    [/gemini|gemma|google/, 'google.svg'],
    [/mistral/, 'mistral.svg'],
    [/meta\.|llama/, 'meta_llama.svg'],
    [/cohere/, 'cohere.svg'],
    [/openai|gpt-/, 'openai_small.svg'],
    [/qwen/, 'qwen.png'],
    [/nvidia/, 'nvidia_nim.svg'],
    [/minimax/, 'minimax.svg'],
    [/moonshot|kimi/, 'moonshot.svg'],
    [/xai|grok/, 'xai.svg'],
  ];
  var PROVIDERS = { bedrock: 'bedrock.svg', vertex_ai: 'google.svg', gemini: 'google.svg' };
  var DONE = 'data-afxm-logo';

  function logoFor(name, provider) {
    var lower = name.toLowerCase();
    for (var i = 0; i < VENDORS.length; i++) {
      if (VENDORS[i][0].test(lower)) return VENDORS[i][1];
    }
    return PROVIDERS[provider] || null;
  }

  function paint(row) {
    if (row.hasAttribute(DONE)) return;
    var icon = row.querySelector('svg');
    var labels = row.querySelectorAll('span span');
    if (!icon || labels.length < 2) return;
    row.setAttribute(DONE, '');
    // "Chat · bedrock": the provider follows the mode.
    var provider = (labels[1].textContent.split(' · ')[1] || '').trim();
    var file = logoFor(labels[0].textContent, provider);
    if (!file) return;
    var image = document.createElement('img');
    image.src = logos + file;
    image.alt = '';
    image.width = 16;
    image.height = 16;
    image.style.cssText = 'width:16px;height:16px;flex:none;object-fit:contain';
    // A logo that fails to load gives the chat icon back.
    image.onerror = function () {
      image.replaceWith(icon);
    };
    icon.replaceWith(image);
  }

  function scan() {
    if (!document.querySelector('.moyai-chat-model-picker')) return;
    var rows = document.querySelectorAll('[data-slot=scroll-area] button');
    for (var i = 0; i < rows.length; i++) paint(rows[i]);
  }

  var pending = false;
  new MutationObserver(function () {
    if (pending) return;
    pending = true;
    requestAnimationFrame(function () {
      pending = false;
      scan();
    });
  }).observe(document.documentElement, { childList: true, subtree: true });
})();
