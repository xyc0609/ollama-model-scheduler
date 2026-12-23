using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using Microsoft.Win32;
using Map = System.Collections.Generic.Dictionary<string, object>;
using Path = System.IO.Path;
using Polyline = System.Windows.Shapes.Polyline;

namespace Residency {
    sealed partial class Manager : Window {
        static ComboBox Choice(IEnumerable<string> labels, int selected) {
            return new ComboBox { ItemsSource=labels.ToArray(), SelectedIndex=Math.Max(0,selected),
                MinWidth=96, MaxWidth=300, Padding=new Thickness(7), Margin=new Thickness(4), VerticalAlignment=VerticalAlignment.Center };
        }
        static TextBox Input(string value, int width = 190) {
            return new TextBox { Text=value, Width=width, Padding=new Thickness(7), Margin=new Thickness(4),
                VerticalAlignment=VerticalAlignment.Center };
        }
        void Field(Panel card, string name, FrameworkElement input) {
            var row = new DockPanel();
            DockPanel.SetDock(input,Dock.Right);
            row.Children.Add(input);
            row.Children.Add(Label(name));
            card.Children.Add(row);
        }
        void Meter(Panel card, string name, object used, object total, string pressure) {
            bool valid = used != null && total != null && Convert.ToDouble(total) > 0;
            double ratio = valid ? Convert.ToDouble(used) / Convert.ToDouble(total) : 0;
            card.Children.Add(Label(name + "    " + GB(used) + " / " + GB(total) + "    " +
                (valid ? Percent(ratio*100) : "—") + "   ·   " + NameOf(pressure),15,true));
            if (valid) card.Children.Add(new ProgressBar {
                Height=10, Minimum=0, Maximum=1, Value=Math.Min(1,ratio), Margin=new Thickness(4,5,4,10),
                Foreground=pressure=="critical" ? Brushes.IndianRed : pressure=="warning" ? Brushes.Goldenrod : Brushes.SeaGreen
            });
        }
        bool detailsOpen;
        void HardwareCard(Map host) {
            var graphics = Obj(host,"graphics");
            var sizes = Card("");
            Meter(sizes,L("Memory","内存"), Value(host,"used"), Value(host,"total"), Str(host,"pressure"));
            Meter(sizes,L("Dedicated VRAM","独立显存"), Value(graphics,"used"), Value(graphics,"total"), Str(graphics,"pressure"));
            sizes.Children.Add(Label("CPU  " + Percent(Value(host,"cpu")) + "    ·    GPU  " + Percent(Value(graphics,"load"))));
            var details = new StackPanel();
            var sys = Obj(status,"system");
            var power = Obj(status,"power");
            details.Children.Add(Label("Windows " + Str(sys,"os") + "  " + Str(sys,"architecture") + "   ·   " +
                Str(sys,"processor") + "   ·   " +
                (Value(sys,"cores")==null ? "" : Str(sys,"cores") + L(" cores / "," 核心 / ")) + Str(sys,"threads") + L(" logical cores"," 逻辑核心")));
            details.Children.Add(Label("Ollama  " + (Str(status,"backendVersion")=="" ? "—" : Str(status,"backendVersion")) +
                "   ·   " + NameOf(Str(power,"source")) + " " + Percent(Value(power,"percent"))));
            details.Children.Add(Label(L("CPU temperature  ","CPU 温度  ") +
                (Value(power,"cpuCelsius")==null ? NameOf("unknown") : Str(power,"cpuCelsius") + " °C") +
                L("   ·   Graphics adapters  ","   ·   显卡数量  ") +
                (Value(host,"adapters")==null ? NameOf("unknown") : Rows(host,"adapters").Count().ToString())));
            foreach (var card in Rows(host,"adapters")) {
                details.Children.Add(Label(Str(card,"name") + "   ·   " + L("Driver ","驱动 ") + (Str(card,"driver")=="" ? NameOf("unknown") : Str(card,"driver")),14,true));
                details.Children.Add(Label(L("Dedicated ","独立显存 ") + GB(Value(card,"used")) + " / " + GB(Value(card,"dedicated")) +
                    L("   ·   Shared ","   ·   共享显存 ") + GB(Value(card,"sharedUsed")) + " / " + GB(Value(card,"shared")) +
                    "   ·   " + Percent(Value(card,"load")) + L("   ·   Temperature ","   ·   温度 ") +
                    (Value(card,"temperature") == null ? NameOf("unknown") : Str(card,"temperature")+" °C")));
            }
            var disclosure = new Expander {Header=L("Hardware details","硬件详情"), IsExpanded=detailsOpen,
                Margin=new Thickness(4), Content=details, Foreground=Foreground};
            disclosure.Expanded += (s,e) => detailsOpen = true;
            disclosure.Collapsed += (s,e) => detailsOpen = false;
            sizes.Children.Add(disclosure);
        }
        void HomePage() {
            double position = scroll.VerticalOffset;
            content.Children.Clear();
            var prefs = Obj(status,"startup");
            var exec = Obj(status,"execution");
            bool listening = Yes(status,"listening");
            var summary = Card(L("Service  ·  ","调度服务  ·  ") + NameOf(Str(status,"state")) +
                (Yes(status,"paused") ? "   ·   " + NameOf("paused") : ""));
            summary.Children.Add(Line(ButtonFor(listening ? L("Stop","停止服务") : L("Start","启动服务"),
                () => Run(listening ? "stop" : "start")), Label("127.0.0.1:" + Str(prefs,"port") +
                "   ·   " + NameOf(Str(prefs,"mode")))));
            if (Str(status,"issue") != "") summary.Children.Add(Label(NameOf(Str(status,"issue"))));
            if (!verifying && !listening && Num(prefs,"port")==11434 && Str(status,"issue")=="port-in-use" && Original.IsOriginal())
                summary.Children.Add(ButtonFor(L("Hand over from Ollama…","接管原 Ollama…"),()=>Handover(false)));
            if (!verifying && Original.Recorded(home))
                summary.Children.Add(ButtonFor(L("Restore original Ollama…","恢复原 Ollama…"),()=>Handover(true)));
            if (Str(status,"startupProblem") != "") summary.Children.Add(Label(L("Check the selected model and available memory.","请检查选定的模型和可用内存。")));
            var modeRow = Line();
            foreach (string item in modes) {
                string mode=item;
                modeRow.Children.Add(ButtonFor(NameOf(mode), () => Run("mode",new {mode}),mode==Str(Obj(status,"settings"),"workMode")));
            }
            summary.Children.Add(modeRow);
            HardwareCard(Obj(status,"memory"));
            var residents = Card(L("Resident models","驻留模型"));
            var list = Rows(status,"residents").OrderByDescending(row => Num(row,"size")).ToList();
            if (!Yes(status,"residencyFresh") && Str(status,"state")=="unavailable")
                residents.Children.Add(Label(L("Waiting for verified model status","正在等待真实运行状态")));
            else if (list.Count==0) residents.Children.Add(Label(L("No resident models","当前没有驻留模型")));
            else foreach (var row in list) {
                if (row != list.First()) residents.Children.Add(new Separator {Margin=new Thickness(4,9,4,9)});
                Field(residents,Str(row,"name"),Label(GB(Value(row,"size")),16,true));
                residents.Children.Add(Label(NameOf(Str(row,"role"))+"   ·   "+NameOf(Str(row,"device"))+
                    L("   ·   Priority ","   ·   优先级 ")+Str(row,"priority")+
                    (Yes(row,"preferred") ? L("   ·   Protected","   ·   优先常驻") : "")));
            }
            var tasks = Card(L("Running  ","正在执行  ")+Num(exec,"active")+L("    ·    Waiting  ","    ·    排队  ")+Num(exec,"waiting"));
            if (Str(exec,"mode")!="") tasks.Children.Add(Label(NameOf(Str(exec,"mode"))));
            foreach (var task in Rows(exec,"tasks")) tasks.Children.Add(Label(Str(task,"model")+"   ·   "+NameOf(Str(task,"state"))));
            var buttons = Line();
            foreach (string item in actions) {
                string action = item;
                if (action == (Yes(status,"paused") ? "pause" : "resume")) continue;
                buttons.Children.Add(ButtonFor(NameOf(action),() => Run("resources",new {action})));
            }
            tasks.Children.Add(buttons);
            var resources=Obj(status,"resources");
            if (Str(resources,"pending") != "") tasks.Children.Add(Label(L("Waiting for current tasks","等待当前任务完成")));
            if (Str(resources,"issue") != "") tasks.Children.Add(Label(L("Resource release failed","资源释放失败")));
            scroll.ScrollToVerticalOffset(position);
        }
        readonly List<Action> modelUpdates = new List<Action>();
        System.Threading.Tasks.Task modelLoad;
        async System.Threading.Tasks.Task Models() {
            int request = generation;
            var search = Input("",270);
            content.Children.Add(Line(Label(L("Search","搜索")),search, ButtonFor(L("Refresh","刷新"), () => Navigate(1))));
            if (!Yes(status,"listening")) {
                Card("").Children.Add(ButtonFor(L("Start service","启动服务"),() => Run("start")));
                return;
            }
            try {
                var result = await bridge.Call("models");
                var latest = await bridge.Call("status");
                if (request != generation) return;
                status = latest;
                var residents = Rows(status,"residents").ToDictionary(r => Str(r,"name"),StringComparer.OrdinalIgnoreCase);
                var entries = new List<KeyValuePair<string,UIElement>>();
                foreach (Map item in Rows(result,"models").OrderBy(m => Str(m,"role")!="llm").ThenByDescending(m => residents.ContainsKey(Str(m,"name")))) {
                    Map model=item;
                    string id=Str(model,"name");
                    bool loaded = false;
                    var card = Card(Str(model,"displayName"));
                    var detail = Label("");
                    var action = ButtonFor("", () => Run("model",new {model=id,action=loaded ? "unload" : "load"}));
                    Action update = () => {
                        var resident = Rows(status,"residents").FirstOrDefault(r=>String.Equals(Str(r,"name"),id,StringComparison.OrdinalIgnoreCase));
                        loaded = resident!=null && Yes(status,"residencyFresh");
                        var phase = Str(Obj(status,"phases"),id.ToLowerInvariant());
                        string state = phase!="" ? NameOf(phase) : !Yes(status,"residencyFresh") ? NameOf("unknown") :
                            loaded ? L("Loaded","已加载") : L("Not loaded","未加载");
                        detail.Text = NameOf(Str(model,"role")) + "  ·  " + state + L("  ·  File ","  ·  文件 ") + GB(Value(model,"bytes")) +
                            (loaded ? L("  ·  Runtime ","  ·  运行内存 ") + GB(Value(resident,"size")) : "");
                        action.Content = loaded ? L("Release","释放") : L("Load","加载");
                        action.IsEnabled = !acting && Yes(status,"residencyFresh") && !(loaded && Yes(model,"pinned")) && phase=="";
                    };
                    modelUpdates.Add(update);
                    update();
                    card.Children.Add(detail);
                    card.Children.Add(Line(action));
                    var body = new StackPanel();
                    body.Children.Add(Label(id + "  ·  " + Str(model,"quantization")));
                    var forecast = Obj(model,"forecast");
                    var advice = Obj(model,"recommendation");
                    body.Children.Add(Label(L("Estimated runtime ","预计运行 ") + GB(Value(forecast,"runtime")) +
                        L("  ·  Load peak ","  ·  加载峰值 ") + GB(Value(forecast,"peak")) +
                        L("  ·  Suggested context ","  ·  建议上下文 ") + Str(advice,"context")));
                    if (Yes(advice,"warning")) body.Children.Add(Label(L("Limited headroom. Releasable models  ","资源紧张，可释放模型  ")+String.Join(", ",Items(advice,"releasable"))));
                    foreach (var estimate in Rows(model,"contexts"))
                        body.Children.Add(Label(Str(estimate,"context")+" tokens    "+GB(Value(estimate,"runtime"))+L("   ·   peak ","   ·   峰值 ")+GB(Value(estimate,"peak"))));
                    EditModel(body,model);
                    card.Children.Add(new Expander {Header=L("Details and rules","详情与驻留规则"),Foreground=Foreground,Content=body,Margin=new Thickness(4)});
                    entries.Add(new KeyValuePair<string,UIElement>(id+" "+Str(model,"displayName"),content.Children[content.Children.Count-1]));
                }
                search.TextChanged += (s,e) => {
                    foreach (var entry in entries) entry.Value.Visibility = entry.Key.IndexOf(search.Text.Trim(),StringComparison.OrdinalIgnoreCase)>=0 ?
                        Visibility.Visible : Visibility.Collapsed;
                };
            } catch (Exception error) { if (verifying) throw; if (request==generation) Error(error); }
        }
        static Map Clone(Map data) { return Bridge.Json().Deserialize<Map>(Bridge.Json().Serialize(data)); }
        void EditModel(Panel card, Map model) {
            string id = Str(model,"name");
            var selected = Obj(status,"settings");
            var name = Input(Str(model,"displayName"));
            string[] groups = Obj(selected,"groups").Keys.ToArray();
            var group = Choice(groups.Select(NameOf), Array.IndexOf(groups, Str(model,"group")));
            var priorities = Enumerable.Range(0,10).Select(v=>v.ToString()).ToList();
            priorities.Insert(0,L("Inherit","跟随任务"));
            var before = Obj(Obj(selected,"models"),id.ToLowerInvariant());
            var priority = Choice(priorities,Value(before,"priority")==null ? 0 : 1+(int)Num(before,"priority"));
            string[] rules={"global","immediate","idle-3","idle-5","idle-15","idle-30","prefer","always","custom"};
            var policy=Choice(new [] {L("Global","跟随模式"),L("Release after use","用完释放"),"3 min","5 min","15 min","30 min",
                L("Prefer retention","优先保留"),L("Always (helpers)","常驻辅助模型"),L("Custom seconds","自定义秒数")},Array.IndexOf(rules,Str(model,"residency")));
            var seconds = Input(Str(before,"idleSeconds"));
            var pin = new CheckBox {Content=L("Dedicated completion","常驻代码补全"),Foreground=Foreground,Margin=new Thickness(6),
                IsChecked=Str(selected,"autocomplete")==id, IsEnabled=Items(model,"capabilities").Contains("completion")};
            Field(card,L("Name","名称"),name);
            Field(card,L("Group","分类"),group);
            Field(card,L("Priority","优先级"),priority);
            Field(card,L("Residency","驻留策略"),policy);
            Field(card,L("Custom timeout (s)","自定义空闲秒数"),seconds);
            card.Children.Add(pin);
            card.Children.Add(ButtonFor(L("Save rule","保存规则"),() => {
                var next=Clone(selected);
                var rule=Clone(before);
                rule["displayName"]=name.Text;
                rule["group"]=groups[group.SelectedIndex];
                if (priority.SelectedIndex==0) rule.Remove("priority");
                else rule["priority"]=priority.SelectedIndex-1;
                rule["residency"]=rules[policy.SelectedIndex];
                if (rules[policy.SelectedIndex]=="custom") {
                    int n;
                    if (!Int32.TryParse(seconds.Text,out n)) { banner.Text=L("Enter an idle duration.","请填写空闲秒数。"); return; }
                    rule["idleSeconds"]=n;
                }
                if (pin.IsChecked==true) { next["autocomplete"]=id; rule["group"]="autocomplete"; }
                else if (Str(next,"autocomplete")==id) next["autocomplete"]="";
                Obj(next,"models")[id.ToLowerInvariant()]=rule;
                Run("settings", next);
            }));
        }
    }
}
