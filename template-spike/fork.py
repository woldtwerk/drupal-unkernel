"""Turn pristine recipe copies in <dir> into the fork. Every edit asserts that it matched.

Usage: python3 -I fork.py <recipes-dir>
"""
import glob, json, os, re, sys

root = sys.argv[1]
base = f"{root}/drupal_cms_site_template_base"


def read(p):
    with open(p, encoding="utf-8") as f:
        return f.read()


def write(p, s):
    with open(p, "w", encoding="utf-8") as f:
        f.write(s)


def sub(s, old, new="", count=1):
    assert s.count(old) >= 1, f"not found: {old!r}"
    return s.replace(old, new, count)


def drop_block(s, key, indent):
    """Remove the YAML mapping entry `key` at `indent` spaces, with its children and the comment lines above it."""
    lines = s.split("\n")
    head = " " * indent + key + ":"
    hits = [i for i, l in enumerate(lines) if l == head or l.startswith(head + " ")]
    assert len(hits) == 1, f"{key!r} at {indent}: {len(hits)} matches"
    start = hits[0]
    end = start + 1
    while end < len(lines) and (lines[end].startswith(" " * (indent + 1))):
        end += 1
    while start > 0 and lines[start - 1].lstrip().startswith("#"):
        start -= 1
    # keep one blank line between the neighbours
    while end < len(lines) - 1 and lines[end] == "" and (start == 0 or lines[start - 1] == ""):
        end += 1
    del lines[start:end]
    return "\n".join(lines)


def drop_item(s, item, indent):
    line = " " * indent + "- " + item + "\n"
    assert s.count(line) >= 1, f"list item not found: {item!r} at {indent}"
    return s.replace(line, "", 1)


# --- base recipe.yml ---------------------------------------------------------------------------------------------
p = f"{base}/recipe.yml"
s = read(p)
for r in ["core/recipes/core_recommended_maintenance", "core/recipes/core_recommended_performance", "easy_email_express"]:
    s = drop_item(s, r, 2)
for m in ["announcements_feed", "automatic_updates", "autosave_form", "dashboard", "dblog", "drupical", "eca_base",
          "eca_config", "eca_content", "eca_form", "eca_misc", "eca_render", "eca_ui", "eca_user", "modeler",
          "navigation_extra_tools", "project_browser", "scheduler", "scheduler_content_moderation_integration",
          "seo_checklist", "trash", "update", "view_password"]:
    s = drop_item(s, m, 2)
# What the two dropped core recipes installed minus automated_cron, announcements_feed, dblog and big_pipe;
# content_moderation came in only as a dependency of scheduler_content_moderation_integration; plus this repo's modules.
s = sub(s, "install:\n", "install:\n  # From core_recommended_performance, without big_pipe.\n  - page_cache\n  - dynamic_page_cache\n"
        "  # Needed by workflows.workflow.basic_editorial.\n  - content_moderation\n"
        "  # This repository's modules.\n  - cached_requirements\n  - cache_version\n")
# From core_recommended_maintenance, without automated_cron and the watchdog view.
s = sub(s, "      - system.menu.footer\n", "      - system.menu.footer\n      - system.cron\n")
for m in ["scheduler", "scheduler_content_moderation_integration", "trash"]:
    s = sub(s, f"    {m}: '*'\n")
for k in ["announcements_feed.settings", "automatic_updates.settings", "autosave_form.settings",
          "core.menu.static_menu_link_overrides", "project_browser.admin_settings", "scheduler.settings", "trash.settings",
          "views.view.scheduler_scheduled_media", "views.view.scheduler_scheduled_taxonomy_term",
          "?canvas.component.block.announce_block", "?canvas.component.block.dashboard_placeholder",
          "?canvas.component.block.dashboard_site_status", "?canvas.component.block.navigation_dashboard",
          "canvas.component.block.project_browser_block.*",
          "?canvas.component.block.views_block.publishing_content-block_scheduled", "?canvas.component.block.events_block"]:
    s = drop_block(s, k, 4)
s = drop_block(s, "sections.0.components.2622e40b-8786-4b8c-8883-19e49da53023", 8)
for perm in ["access trash", "schedule publishing of nodes", "view scheduled content", "view welcome dashboard"]:
    s = drop_item(s, f"'{perm}'", 8)
# Post-install state of install-site.sh
s = sub(s, "        auto_decorate_final_html: true\n", "        # Re-parses the whole HTML of every response in PHP.\n        auto_decorate_final_html: false\n")
s = sub(s, "    system.site:\n", "    # No network in the guest.\n    system.advisories:\n      simpleConfigUpdate:\n        enabled: false\n\n"
        "    # PHP builds each CSS/JS aggregate on first use.\n    system.performance:\n      simpleConfigUpdate:\n"
        "        css.preprocess: false\n        js.preprocess: false\n\n    system.site:\n")
write(p, s)

# --- site templates ----------------------------------------------------------------------------------------------
for t in ["mercury_demo", "drupal_cms_starter"]:
    p = f"{root}/{t}/recipe.yml"
    write(p, drop_block(read(p), "project_browser.admin_settings", 4))

# --- composer.json: metadata only --------------------------------------------------------------------------------
p = f"{base}/composer.json"
j = json.loads(read(p))
for m in ["automatic_updates", "autosave_form", "trash", "dashboard", "drupical", "easy_email_express", "eca", "modeler",
          "navigation_extra_tools", "project_browser", "scheduler", "scheduler_content_moderation_integration",
          "seo_checklist", "view_password"]:
    del j["require"][f"drupal/{m}"]
write(p, json.dumps(j, indent=4) + "\n")

# --- base config -------------------------------------------------------------------------------------------------
gone = glob.glob(f"{base}/config/eca.eca.*.yml") + glob.glob(f"{base}/config/responsive_image.styles.*.yml") + [
    f"{base}/config/dashboard.dashboard.welcome.yml", f"{base}/config/package_manager.settings.yml"]
for f in gone:
    os.remove(f)
print(f"deleted {len(gone)} config files")

# Displays that used the responsive image styles: hide the field, as today's installed site ends up after
# uninstalling ECA (which defines the styles' breakpoints).
n = 0
for f in sorted(glob.glob(f"{base}/config/core.entity_view_display.media.image.*.yml")):
    s = read(f)
    if "responsive_image" not in s:
        continue
    s, a = re.subn(r"    - responsive_image\.styles\.\S+\n", "", s)
    s = sub(s, "  module:\n    - responsive_image\n")
    s, b = re.subn(r"^content:\n(?:  .*\n)+?(?=hidden:)", "content: {  }\n", s, flags=re.M)
    s = sub(s, "hidden:\n  created: true\n", "hidden:\n  created: true\n  field_media_image: true\n")
    assert a == 1 and b == 1, f
    write(f, s)
    n += 1
print(f"hid the image field in {n} view displays")

p = f"{base}/config/node.type.page.yml"
s = read(p)
s = drop_block(s, "scheduler", 2)
s = sub(s, "dependencies:\n  module:\n    - scheduler\n", "dependencies: {  }\n")
s = re.sub(r"^third_party_settings:\n(?=\S)", "", s, flags=re.M)
write(p, s)

p = f"{base}/config/core.entity_form_display.node.page.default.yml"
s = drop_item(read(p), "scheduler", 4)
for k in ["publish_on", "publish_state", "publish_status", "scheduler_settings", "unpublish_on", "unpublish_state"]:
    s = drop_block(s, k, 2)
write(p, s)

p = f"{base}/config/views.view.publishing_content.yml"
write(p, drop_block(read(p), "block_scheduled", 2))
