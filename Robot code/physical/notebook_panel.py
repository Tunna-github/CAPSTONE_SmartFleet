"""Notebook-only status/preview panel. Does not authorize motion."""
import html
import threading
import time


def show(agent, existing=None):
    import ipywidgets as w
    from IPython.display import display
    if existing is None:
        camera=w.Image(format='jpeg',width=640,height=480)
        status=w.HTML()
        stop=w.Button(description='STOP controller',button_style='danger',icon='stop')
    else:
        status,camera,stop=existing[:3]
        # Rebind our existing panel after a scoped controller reload in Jupyter.
        for handler in list(stop._click_handlers.callbacks):
            stop.on_click(handler,remove=True)
    if existing is not None and len(existing)==5:
        next_qr,confirm=existing[3:]
        for handler in list(confirm._click_handlers.callbacks):
            confirm.on_click(handler,remove=True)
    else:
        next_qr=w.Text(description='Next QR',placeholder='e.g. 1',layout=w.Layout(width='165px'))
        confirm=w.Button(description='Confirm facing next QR',layout=w.Layout(width='210px'),disabled=True)
        controls=w.HBox([next_qr,confirm],layout=w.Layout(display='flex' if agent.agent.line_demo else 'none'))
        display(w.VBox([status,camera,controls,stop]) if existing is None else controls)

    def confirm_direction(_):
        try:
            next_checkpoint=int(next_qr.value.strip())
        except ValueError:
            agent.direction_confirmation='Enter the number of the next QR checkpoint.'
            return
        agent.request_direction_confirmation(agent.agent.current,next_checkpoint)

    confirm.on_click(confirm_direction)
    stop.on_click(lambda _:agent.close())
    def update():
        while True:
            try:
                a=agent.agent
                sample=agent.io.sample()
                line=sample.get('line',{})
                ids=', '.join(str(x) for x in sample.get('markers',{})) or 'none'
                error=agent.io.fault or a.error or ''
                warning=getattr(a,'communication_warning',None) or ''
                direction_confirmation=agent.direction_confirmation
                confirm.disabled=not (agent.running and a.can_confirm_direction())
                status.value=('<h3>JetRacer '+html.escape(a.code)+'</h3><p>MQTT: '+('connected' if a.connected else 'disconnected')+
                    ' · Backend READY: '+str(a.ready)+' · State: <b>'+html.escape(a.state)+'</b></p><p>Visible ArUco: <b>'+ids+
                    '</b> · Last checkpoint: '+str(a.current)+' · Line: '+('visible' if line.get('visible') else 'not visible')+
                    ' · Battery: '+str(sample.get('batteryPercent','?'))+'%</p><p>Task: '+str(a.route.get('taskId') if a.route else 'waiting for next task')+
                    '</p><p style="color:#dc2626">'+html.escape(error)+'</p><p style="color:#b45309">'+html.escape(warning)+
                    '</p><p>'+html.escape(direction_confirmation)+'</p><p>Create/assign a MANUAL task on SmartFleet. Use web Pause to keep the same task; STOP controller ends this controller session.</p>')
                preview=getattr(agent.io,'preview_jpeg',b'')
                if preview:camera.value=preview
                if not agent.running:break
                time.sleep(.5)
            except Exception as ex:
                status.value='<p>'+html.escape(str(ex))+'</p>'
                break
    thread=threading.Thread(target=update)
    thread.daemon=True
    thread.start()
    return status,camera,stop,next_qr,confirm
