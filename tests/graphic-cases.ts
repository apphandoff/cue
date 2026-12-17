export function graphicCases(src:string){
  const points=[[10,130],[130,40],[240,115],[388,16]];
  return [
    {type:"photo_card",src,tilt_deg:3},
    {type:"polaroid_card",src,caption:"Figure 01"},
    {type:"archival_document",src,title:"The edit",body:"The first frame sets the scene. Each cut asks what comes next."},
    {type:"screen_window",src,top_bar:true,glow_ring:"#5280eb"},
    {type:"collage_stack",clips:[src,src,src]},
    {type:"hook_card",text:"In motion",fill_color:"#4c5687"},
    {type:"label_pill",icon:"lucide:move",text:"MOVE",border_color:"#ee7755"},
    {type:"verdict_stamp",text:"CONFIRMED"},
    {type:"ranking_list",items:["Compose","Light","Cut"],active_index:1,progressive_reveal:true},
    {type:"viewfinder_hud"},
    {type:"arrow_path",points,head_style:"filled",dash_pattern:[10,6]},
    {type:"focus_box"},
    {type:"highlighter_sweep",blend_mode:"screen"},
    {type:"redaction_bar",height_px:45,color:"#cc4433"},
    {type:"hand_drawn_mark",mark:"circle",stroke_width:5},
    {type:"basic_shapes",shape:"diamond",stroke:{color:"#ee7755",width_px:3},dash:[8,6],fill:"#4c5687"},
    {type:"bar_chart",values:[15,28,11],labels:["First","Second","Third"]},
    {type:"line_chart",points,glow:4,threshold_line:90},
    {type:"icon_grid",icon_svg:'<path d="M12 0 L24 22H0Z"/>',total_count:12,active_count:5},
    {type:"checklist",items:["Light","Stage","Action"],checked_indices:[0,2]},
    {type:"versus_split",labels:["THEN","NOW"],tilt_deg:-12}
  ];
}
