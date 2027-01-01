import os

app = os.environ["AMDL_APP"]
format = "UDZO"
filesystem = "HFS+"
files = [app]
symlinks = {"Applications": "/Applications"}
background = os.environ["AMDL_BACKGROUND"]
window_rect = ((180, 150), (680, 400))
default_view = "icon-view"
icon_size = 110
text_size = 13
arrange_by = None
icon_locations = {os.path.basename(app): (175, 225), "Applications": (505, 225)}
show_status_bar = False
show_toolbar = False
show_pathbar = False
show_sidebar = False
