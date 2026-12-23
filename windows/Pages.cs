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
        void Settings() {
            var prefs=Obj(status,"startup");
            var config=Obj(status,"settings");
            var display=Card(L("Appearance","界面"));
            display.Children.Add(Line(
                ButtonFor(L("中文","English"),() => { english=!english; Appearance(); }),
                ButtonFor(dark?L("Light mode","浅色模式"):L("Dark mode","深色模式"),() => { dark=!dark; Appearance(); })));
            if (prefs.Count==0) return;
            var service=Card(L("Startup","启动方式"));
            string[] starts={"manual","login","demand"};
            var start=Choice(starts.Select(NameOf),Array.IndexOf(starts,Str(prefs,"mode")));
            var port=Input(Str(prefs,"port"));
            var apps=Input(String.Join(", ",Items(prefs,"apps")),300);
            Field(service,L("Start service","启动服务"),start);
            Field(service,L("Loopback port","本机端口"),port);
            Field(service,L("Associated apps · Code.exe, Ollama.exe","关联应用 · 例如 Code.exe"),apps);
            service.Children.Add(ButtonFor(L("Apply startup","保存启动方式"),() => {
                int value;
                if (!Int32.TryParse(port.Text,out value)) { banner.Text=L("Invalid port","端口无效"); return; }
                var names=apps.Text.Split(',').Select(name=>name.Trim()).Where(name=>name!="").Distinct().ToArray();
                Run("startup",new {mode=starts[start.SelectedIndex],port=value,apps=names});
            }));
            var rules=Card(L("Scheduling","调度策略"));
            var mode=Choice(modes.Select(NameOf),Array.IndexOf(modes,Str(config,"workMode")));
            Field(rules,L("Work mode","工作模式"),mode);
            var preload=new CheckBox {Content=L("Preload on AC power in Adaptive mode","智能模式下接通电源时预加载"),Foreground=Foreground,
                IsChecked=Yes(config,"preload"),Margin=new Thickness(4,9,4,9)};
            var serial=new CheckBox {Content=L("Force serial scheduling","强制串行调度"),Foreground=Foreground,IsChecked=Yes(config,"serial"),Margin=new Thickness(4)};
            rules.Children.Add(preload); rules.Children.Add(serial);
            var advanced=new StackPanel();
            var timeouts=new Dictionary<string,TextBox>();
            foreach (var field in new [] {"queueTimeoutSeconds","loadTimeoutSeconds","inferenceTimeoutSeconds"}) {
                var box=Input(Value(config,field)==null ? (field=="loadTimeoutSeconds"?"300":"0") : Str(config,field));
                timeouts[field]=box;
                Field(advanced,field=="queueTimeoutSeconds"?L("Queue timeout (s)","排队超时（秒）"):
                    field=="loadTimeoutSeconds"?L("Load timeout (s)","加载超时（秒）"):L("Inference timeout (0 = unlimited)","推理超时（0 为不限）"),box);
            }
            var selections=new Dictionary<string,ComboBox>();
            var appsList=Items(prefs,"apps").Select(o=>o.ToString()).Union(Obj(config,"appPriorities").Keys).ToList();
            foreach (var id in kinds.Concat(appsList).Distinct()) {
                string key=id;
                bool task=kinds.Contains(key);
                var saved=Value(Obj(config,task?"taskPriorities":"appPriorities"),key);
                var picker=Choice(new [] { L("Default","默认") }.Concat(Enumerable.Range(0,10).Select(i=>i.ToString())),saved==null?0:Convert.ToInt32(saved)+1);
                selections[key]=picker;
                if (task) Field(advanced,NameOf(key),picker);
                else {
                    advanced.Children.Add(Line(Label(key),picker,ButtonFor(L("Create client key","生成调用密钥"),()=>Caller(key)),
                        ButtonFor(L("Revoke","撤销"),()=>Run("caller",new {app=key,revoke=true}))));
                }
            }
            advanced.Children.Add(Label(L("App priorities use a registered client API key. Other requests follow model and task rules.",
                "应用优先级按客户端密钥识别，其他请求依照模型和任务规则调度。")));
            rules.Children.Add(new Expander {Header=L("Timeouts and priorities","超时及优先级"),Content=advanced,Foreground=Foreground,Margin=new Thickness(5)});
            rules.Children.Add(ButtonFor(L("Save scheduling","保存调度策略"),() => {
                var next=Clone(config);
                next["workMode"]=modes[mode.SelectedIndex];
                next["serial"]=serial.IsChecked==true;
                next["preload"]=preload.IsChecked==true;
                foreach (var entry in timeouts) {
                    int value;
                    if (!Int32.TryParse(entry.Value.Text,out value)) { banner.Text=L("Enter a timeout in seconds.","请输入有效的超时秒数。"); return; }
                    next[entry.Key]=value;
                }
                Map tasks=new Map(), applications=new Map();
                foreach (var item in selections) {
                    var target = kinds.Contains(item.Key) ? tasks : applications;
                    if (item.Value.SelectedIndex>0) target[item.Key]=item.Value.SelectedIndex-1;
                }
                next["taskPriorities"]=tasks;
                next["appPriorities"]=applications;
                Run("settings",next);
            }));
            var files=Card(L("Configuration","配置文件"));
            files.Children.Add(Line(ButtonFor(L("Export","导出"),Export), ButtonFor(L("Import","导入"),Import),
                ButtonFor(L("Restore before import","恢复导入前配置"),()=> {
                    if (Confirm(L("Restore saved configuration?","恢复导入前的配置？"))) Run("restore");
                })));
        }
        bool Confirm(string message) {
            return MessageBox.Show(this,message,Paths.Title,MessageBoxButton.OKCancel,MessageBoxImage.Question)==MessageBoxResult.OK;
        }
        void Appearance() {
            if (!verifying) File.WriteAllText(Path.Combine(home,"appearance.txt"), (english?"en":"zh")+(dark?"dark":"light"));
            Theme(); TrayMenu(); Navigate(page);
        }
        async void Caller(string id) {
            if (!Confirm(L("Replace the current key for ","为此应用重新生成密钥  ")+id+"?")) return;
            try {
                var key=await bridge.Call("caller",new {app=id});
                var field=Input(Str(key,"token"),380);
                field.IsReadOnly=true;
                new Window {Title=L("Client API key","客户端 API 密钥"),SizeToContent=SizeToContent.WidthAndHeight,Owner=this,
                    Content=field,WindowStartupLocation=WindowStartupLocation.CenterOwner}.ShowDialog();
            } catch (Exception error) { Error(error); }
        }
        async void Export() {
            var panel=new SaveFileDialog {Filter="JSON|*.json",FileName="Ollama-Residency-Configuration.json"};
            if (panel.ShowDialog(this)!=true) return;
            try { File.WriteAllText(panel.FileName,Bridge.Json().Serialize(await bridge.Call("export")),new UTF8Encoding(false)); }
            catch (Exception error) { Error(error); }
        }
        void Import() {
            var panel=new OpenFileDialog {Filter="JSON|*.json"};
            if (panel.ShowDialog(this)!=true || !Confirm(L("Apply and back up the current configuration?","备份当前设置并应用所选配置？"))) return;
            try {
                if (new FileInfo(panel.FileName).Length>65536) throw new InvalidDataException(L("File too large","配置文件过大"));
                Run("import",new {json=File.ReadAllText(panel.FileName)});
            } catch (Exception error) { Error(error); }
        }
        void Plot(Panel panel, List<Map> points, string key, Brush color, string label) {
            var samples=points.Where(p=>Value(p,key)!=null).ToList();
            if (samples.Count==0) return;
            panel.Children.Add(Label(label+"   "+GB(Value(samples.Last(),key))));
            if (samples.Count<2) return;
            double start=Num(samples.First(),"at");
            double range=Math.Max(1,Num(samples.Last(),"at")-start);
            double maximum=Math.Max(1,samples.Max(p=>Num(p,key=="used"?"total":"vramTotal")));
            var line=new Polyline {Stroke=color,StrokeThickness=2};
            foreach (var point in samples) line.Points.Add(new Point(500*(Num(point,"at")-start)/range,70*(1-Num(point,key)/maximum)));
            var plot=new Canvas {Width=500,Height=70};
            plot.Children.Add(line);
            panel.Children.Add(new Viewbox {Height=70,Stretch=Stretch.Fill,Child=plot});
        }
        async void Activity() {
            int request=generation;
            var box=Card(L("Performance","性能统计"));
            var results=new StackPanel();
            var range=Choice(new [] {L("1 hour","1 小时"),L("24 hours","24 小时"),L("7 days","7 天")},1);
            var kind=Choice(new [] { L("All tasks","全部任务") }.Concat(kinds.Select(NameOf)),0);
            var model=Choice(new [] { L("All models","全部模型") },0);
            int query=0;
            Func<System.Threading.Tasks.Task> update=async () => {
                int token=++query;
                try {
                    var data=await bridge.Call("performance",new {
                        hours=new [] {1,24,168}[range.SelectedIndex],
                        model=model.SelectedIndex>0 ? (string)model.SelectedItem : "",
                        kind=kind.SelectedIndex>0 ? kinds[kind.SelectedIndex-1] : ""});
                    if (request!=generation || token!=query) return;
                    if (model.Items.Count==1 && Items(data,"models").Any()) {
                        model.ItemsSource=new [] {L("All models","全部模型")}.Concat(Items(data,"models").Select(v=>v.ToString())).ToArray();
                        model.SelectedIndex=0;
                    }
                    results.Children.Clear();
                    double ok=Num(data,"successful"), completed=ok+Num(data,"failed");
                    results.Children.Add(Label(L("Success rate   ","请求成功率   ")+(completed==0?"—":Percent(ok*100/completed))));
                    var metrics=Obj(data,"metrics");
                    string[] fields={"tokensPerSecond","firstTokenMs","loadMs","waitMs","inferenceMs","estimateErrorBytes"};
                    string[] labels={L("Output","输出速度"),L("First token","首 Token"),L("Model load","模型加载"),
                        L("Queue wait","排队时间"),L("Inference","推理耗时"),L("Estimate error","内存估算偏差")};
                    for (int i=0;i<fields.Length;i++) {
                        object value=Value(Obj(metrics,fields[i]),"mean");
                        Field(results,labels[i],Label(value==null?"—":i==5?GB(value):Convert.ToDouble(value).ToString("0.0")+(i==0?" tokens/s":" ms")));
                    }
                    var samples=Rows(data,"memory").ToList();
                    Plot(results,samples,"used",accent,L("System memory","系统内存"));
                    Plot(results,samples,"vram",Brushes.MediumSeaGreen,L("Dedicated VRAM","独立显存"));
                } catch (Exception error) { if (request==generation) Error(error); }
            };
            box.Children.Add(Line(range,kind,model,ButtonFor(L("Apply filters","应用筛选"),async () => await update())));
            box.Children.Add(results);
            var log=Card(L("Recent events","最近事件"));
            log.Children.Add(Line(ButtonFor(L("Refresh","刷新"),()=>Navigate(3)),ButtonFor(L("Clear history","清除记录"),() => {
                if (Confirm(L("Clear activity and metrics?","清除运行记录及统计？"))) Run("clear");
            })));
            foreach (var row in Rows(status,"activity").Reverse().Take(80)) {
                DateTime date;
                string time=DateTime.TryParse(Str(row,"at"),out date)?date.ToLocalTime().ToString("HH:mm:ss"):"";
                log.Children.Add(Label(time+"   "+NameOf(Str(row,"event"))+"   "+Str(row,"model")+
                    String.Join(", ",Items(row,"models"))+"   "+Str(row,"reason")));
            }
            if (!verifying) await update();
        }
    }
}
