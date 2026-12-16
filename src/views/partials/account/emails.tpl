{{{ if isSelf }}}
{{{ if !email:disableEdit }}}
<div component="account/emails" class="mt-3">
	<h6 class="fw-semibold mb-2">{{tx("user:emails")}}</h6>
	<ul class="list-group mb-3" component="account/emails/list">
		<li class="list-group-item" component="account/emails/add-item">
			<form component="account/emails/add" class="input-group input-group-sm">
				<input type="email" class="form-control" placeholder="name@example.com" required>
				<button class="btn btn-primary" type="submit">{{tx("user:add-email")}}</button>
			</form>
		</li>
	</ul>
</div>
{{{ end }}}
{{{ end }}}